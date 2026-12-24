/** Seconds a clock may be off before a token counts as expired or not yet valid. */
export const CLOCK_TOLERANCE_SECONDS = 5;

export type IdTokenProblem =
  | "malformed"
  | "algorithm"
  | "unknown_key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "not_yet_valid"
  | "nonce"
  | "subject";

/** Why an ID token was turned down. Never shown as it is: callers put their own sentence on it. */
export class IdTokenError extends Error {
  problem: IdTokenProblem;

  constructor(problem: IdTokenProblem) {
    super(`ID token rejected: ${problem}`);
    this.name = "IdTokenError";
    this.problem = problem;
  }
}

/** One key of a JSON Web Key Set, as published by the issuer. */
export interface JsonWebKeyEntry {
  kty?: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  [key: string]: unknown;
}

/** The claims of an ID token whose signature and claims were checked. */
export interface IdTokenClaims {
  sub: string;
  email: string | null;
  /** True only when the token says so with a boolean. */
  emailVerified: boolean;
  name: string | null;
}

export interface VerifyIdTokenOptions {
  /** Must equal `iss` exactly. */
  issuer: string;
  /** The issued client id the token must be for. */
  audience: string;
  /** The nonce sent with the authorization request of this attempt. */
  nonce: string;
  /**
   * The issuer's signing keys. Called again with `refresh: true` when the
   * token names a key the first answer does not have (keys rotate).
   */
  loadKeys: (refresh: boolean) => Promise<JsonWebKeyEntry[]>;
  /** Milliseconds since the epoch. */
  now?: number;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new IdTokenError("malformed");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new IdTokenError("malformed");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJsonPart(part: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64UrlDecode(part)));
  } catch {
    throw new IdTokenError("malformed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new IdTokenError("malformed");
  return parsed as Record<string, unknown>;
}

/** The payload of a JWT, read WITHOUT checking anything. Only for values that are hints, never for identity. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    return decodeJsonPart(parts[1]);
  } catch {
    return null;
  }
}

function usableKeys(keys: JsonWebKeyEntry[], kid: string): JsonWebKeyEntry[] {
  return keys.filter(
    (key) =>
      key.kid === kid &&
      key.kty === "RSA" &&
      (key.alg === undefined || key.alg === "RS256") &&
      (key.use === undefined || key.use === "sig") &&
      typeof key.n === "string" &&
      typeof key.e === "string",
  );
}

async function findKey(kid: string, loadKeys: VerifyIdTokenOptions["loadKeys"]): Promise<JsonWebKeyEntry> {
  let matches = usableKeys(await loadKeys(false), kid);
  if (matches.length === 0) matches = usableKeys(await loadKeys(true), kid);
  // Two keys under one id would let either sign: neither is trusted.
  const key = matches.length === 1 ? matches[0] : undefined;
  if (!key) throw new IdTokenError("unknown_key");
  return key;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Checks an OpenID Connect ID token the way the Sign in with ChatGPT
 * documentation asks: RS256 signature against the issuer's published keys,
 * then issuer, audience, expiry and nonce. Throws an IdTokenError naming the
 * first check that failed.
 */
export async function verifyIdToken(token: string, options: VerifyIdTokenOptions): Promise<IdTokenClaims> {
  const parts = token.split(".");
  const [headerPart, payloadPart, signaturePart] = parts;
  if (parts.length !== 3 || !headerPart || !payloadPart || !signaturePart) throw new IdTokenError("malformed");

  const header = decodeJsonPart(headerPart);
  if (header.alg !== "RS256" || !asText(header.kid)) throw new IdTokenError("algorithm");
  const signature = base64UrlDecode(signaturePart);

  const jwk = await findKey(header.kid as string, options.loadKeys);
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature as unknown as BufferSource,
      new TextEncoder().encode(`${headerPart}.${payloadPart}`) as unknown as BufferSource,
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new IdTokenError("signature");

  // Only now is the payload worth reading.
  const claims = decodeJsonPart(payloadPart);
  const nowSeconds = (options.now ?? Date.now()) / 1000;

  if (claims.iss !== options.issuer) throw new IdTokenError("issuer");

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(options.audience)) throw new IdTokenError("audience");
  // A token meant for several parties must name this one as the party it was issued to.
  if ((audiences.length > 1 || claims.azp !== undefined) && claims.azp !== options.audience) {
    throw new IdTokenError("audience");
  }

  if (!isNumber(claims.exp) || !isNumber(claims.iat)) throw new IdTokenError("malformed");
  if (claims.exp <= nowSeconds - CLOCK_TOLERANCE_SECONDS) throw new IdTokenError("expired");
  if (claims.nbf !== undefined && (!isNumber(claims.nbf) || claims.nbf > nowSeconds + CLOCK_TOLERANCE_SECONDS)) {
    throw new IdTokenError("not_yet_valid");
  }

  if (typeof claims.nonce !== "string" || !options.nonce || claims.nonce !== options.nonce) {
    throw new IdTokenError("nonce");
  }

  const sub = asText(claims.sub);
  if (!sub) throw new IdTokenError("subject");
  if (claims.sid !== undefined && !asText(claims.sid)) throw new IdTokenError("malformed");

  return {
    sub,
    email: asText(claims.email),
    emailVerified: claims.email_verified === true,
    name: asText(claims.name),
  };
}
