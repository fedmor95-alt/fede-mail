import { beforeAll, describe, expect, it, vi } from "vitest";
import { createTestSigner, type TestSigner } from "@/test/chatgptFakes";
import { IdTokenError, base64UrlDecode, base64UrlEncode, decodeJwtPayload, verifyIdToken } from "./idToken";

const ISSUER = "https://auth.openai.com";
const CLIENT = "oaiapp_abc";
const NONCE = "nonce-1";
const NOW = 1_800_000_000_000;
const seconds = NOW / 1000;

let signer: TestSigner;
let other: TestSigner;

beforeAll(async () => {
  signer = await createTestSigner("key-1");
  other = await createTestSigner("key-1");
});

const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: CLIENT,
  sub: "user-1",
  iat: seconds - 10,
  exp: seconds + 3600,
  nonce: NONCE,
  email: "fede@example.com",
  email_verified: true,
  name: "Fede",
  ...overrides,
});

const verify = (token: string, keys = [signer.publicJwk]) =>
  verifyIdToken(token, { issuer: ISSUER, audience: CLIENT, nonce: NONCE, now: NOW, loadKeys: async () => keys });

async function problemOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (err) {
    if (err instanceof IdTokenError) return err.problem;
    throw err;
  }
  return "accepted";
}

describe("base64url", () => {
  it("round-trips bytes without padding or the characters URLs dislike", () => {
    const bytes = new Uint8Array([251, 255, 254, 0, 1, 2, 3]);
    const encoded = base64UrlEncode(bytes);

    expect(encoded).toBe("-__-AAECAw");
    expect([...base64UrlDecode(encoded)]).toEqual([...bytes]);
  });

  it("refuses text that is not base64url", () => {
    expect(() => base64UrlDecode("a+b/")).toThrow(IdTokenError);
  });
});

describe("verifyIdToken", () => {
  it("accepts a token signed by the issuer's key and returns who signed in", async () => {
    const token = await signer.sign(claims());

    expect(await verify(token)).toEqual({
      sub: "user-1",
      email: "fede@example.com",
      emailVerified: true,
      name: "Fede",
    });
  });

  it("accepts an audience list that names the client, when the token was issued to it", async () => {
    const token = await signer.sign(claims({ aud: [CLIENT, "other"], azp: CLIENT }));

    expect((await verify(token)).sub).toBe("user-1");
  });

  it("rejects a token for another client", async () => {
    expect(await problemOf(verify(await signer.sign(claims({ aud: "oaiapp_other" }))))).toBe("audience");
  });

  it("rejects an audience list without an authorized party, or with another one", async () => {
    expect(await problemOf(verify(await signer.sign(claims({ aud: [CLIENT, "other"] }))))).toBe("audience");
    expect(await problemOf(verify(await signer.sign(claims({ azp: "oaiapp_other" }))))).toBe("audience");
  });

  it("rejects a token with another nonce, or without one", async () => {
    expect(await problemOf(verify(await signer.sign(claims({ nonce: "nonce-2" }))))).toBe("nonce");
    expect(await problemOf(verify(await signer.sign(claims({ nonce: undefined }))))).toBe("nonce");
  });

  it("rejects an expired token, allowing five seconds of clock difference", async () => {
    expect(await problemOf(verify(await signer.sign(claims({ exp: seconds - 6 }))))).toBe("expired");
    expect(await problemOf(verify(await signer.sign(claims({ exp: seconds - 4 }))))).toBe("accepted");
  });

  it("rejects a token that is not valid yet", async () => {
    expect(await problemOf(verify(await signer.sign(claims({ nbf: seconds + 60 }))))).toBe("not_yet_valid");
  });

  it("rejects a token from another issuer", async () => {
    expect(await problemOf(verify(await signer.sign(claims({ iss: "https://auth.openai.com/" }))))).toBe("issuer");
  });

  it("rejects a token without a subject, an expiry or an issue time", async () => {
    expect(await problemOf(verify(await signer.sign(claims({ sub: "" }))))).toBe("subject");
    expect(await problemOf(verify(await signer.sign(claims({ exp: undefined }))))).toBe("malformed");
    expect(await problemOf(verify(await signer.sign(claims({ iat: undefined }))))).toBe("malformed");
  });

  it("rejects a token signed by a key that only shares the id", async () => {
    const forged = await other.sign(claims());

    expect(await problemOf(verify(forged))).toBe("signature");
  });

  it("rejects a token whose payload was changed after signing", async () => {
    const token = await signer.sign(claims());
    const [header, , signature] = token.split(".");
    const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims({ sub: "someone-else" }))));

    expect(await problemOf(verify(`${header}.${payload}.${signature}`))).toBe("signature");
  });

  it("rejects other algorithms, unsigned tokens and tokens that name no key", async () => {
    const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims())));
    const none = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: "none", kid: "key-1" })));

    expect(await problemOf(verify(`${none}.${body}.AAAA`))).toBe("algorithm");
    expect(await problemOf(verify(await signer.sign(claims(), { alg: "HS256" })))).toBe("algorithm");
    expect(await problemOf(verify(await signer.sign(claims(), { kid: undefined })))).toBe("algorithm");
  });

  it("rejects what is not a three-part token", async () => {
    expect(await problemOf(verify("abc"))).toBe("malformed");
    expect(await problemOf(verify("a.b"))).toBe("malformed");
    expect(await problemOf(verify("%%%.e30.AAAA"))).toBe("malformed");
  });

  it("asks for the keys again when the token names one the first answer lacks", async () => {
    const rotated = await createTestSigner("key-2");
    const loadKeys = vi.fn(async (refresh: boolean) => (refresh ? [signer.publicJwk, rotated.publicJwk] : [signer.publicJwk]));
    const token = await rotated.sign(claims());

    const result = await verifyIdToken(token, { issuer: ISSUER, audience: CLIENT, nonce: NONCE, now: NOW, loadKeys });

    expect(result.sub).toBe("user-1");
    expect(loadKeys.mock.calls).toEqual([[false], [true]]);
  });

  it("rejects a key id nobody publishes, and one that two keys share", async () => {
    const unknown = await createTestSigner("key-9");

    expect(await problemOf(verify(await unknown.sign(claims())))).toBe("unknown_key");
    expect(await problemOf(verify(await signer.sign(claims()), [signer.publicJwk, other.publicJwk]))).toBe("unknown_key");
  });

  it("does not use a key published for something other than RS256 signatures", async () => {
    const token = await signer.sign(claims());

    expect(await problemOf(verify(token, [{ ...signer.publicJwk, use: "enc" }]))).toBe("unknown_key");
    expect(await problemOf(verify(token, [{ ...signer.publicJwk, alg: "RS512" }]))).toBe("unknown_key");
  });

  it("does not take an unverified email as verified", async () => {
    const token = await signer.sign(claims({ email_verified: "true" }));

    expect((await verify(token)).emailVerified).toBe(false);
  });
});

describe("decodeJwtPayload", () => {
  it("reads the payload without checking it, and gives null for anything else", async () => {
    const token = await signer.sign({ scope: "a b" });

    expect(decodeJwtPayload(token)).toEqual({ scope: "a b" });
    expect(decodeJwtPayload("opaque-token")).toBeNull();
    expect(decodeJwtPayload("a.%%.c")).toBeNull();
  });
});
