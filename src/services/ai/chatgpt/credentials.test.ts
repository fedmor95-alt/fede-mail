import { describe, expect, it } from "vitest";
import {
  chatGptCredentialMark,
  isChatGptConnected,
  parseCredentials,
  parseRetainedIdentity,
  readRegistration,
  serializeCredentials,
  serializeRetainedIdentity,
  withRegistration,
  type ChatGptCredentials,
} from "./credentials";

const credentials: ChatGptCredentials = {
  version: 1,
  clientId: "oaiapp_abc",
  subject: "user-1",
  accessToken: "at-1",
  refreshToken: "rt-1",
  idToken: "id.token.1",
  tokenType: "Bearer",
  scopes: ["openid", "chatgpt.tokens.use.direct"],
  expiresAt: 2000,
  savedAt: 1000,
};

describe("credentials", () => {
  it("round-trips through the account's secret", () => {
    expect(parseCredentials(serializeCredentials(credentials))).toEqual(credentials);
  });

  it("reads nothing from a missing, damaged or foreign secret", () => {
    expect(parseCredentials(null)).toBeNull();
    expect(parseCredentials("")).toBeNull();
    expect(parseCredentials("sk-a-pasted-api-key")).toBeNull();
    expect(parseCredentials("[]")).toBeNull();
    expect(parseCredentials("{}")).toBeNull();
    expect(parseCredentials(JSON.stringify({ ...credentials, accessToken: "" }))).toBeNull();
    expect(parseCredentials(JSON.stringify({ ...credentials, clientId: 5 }))).toBeNull();
  });

  it("fills what an older or partial record lacks, treating it as already expired", () => {
    const partial = parseCredentials(JSON.stringify({ clientId: "c", subject: "s", accessToken: "a", scopes: ["x", 3] }));

    expect(partial).toEqual({
      version: 1,
      clientId: "c",
      subject: "s",
      accessToken: "a",
      refreshToken: null,
      idToken: null,
      tokenType: "Bearer",
      scopes: ["x"],
      expiresAt: 0,
      savedAt: 0,
    });
  });
});

describe("what is kept when a session ends by itself", () => {
  const identity = { clientId: "oaiapp_abc", subject: "user-1", idToken: "id.token.1" };

  it("holds who the account is and its ID token, and nothing that gives access", () => {
    const secret = serializeRetainedIdentity({ ...credentials, ...identity });

    expect(JSON.parse(secret)).toEqual({ version: 1, ...identity });
    expect(parseRetainedIdentity(secret)).toEqual(identity);
    // It is not a sign-in: whoever needs tokens finds none.
    expect(parseCredentials(secret)).toBeNull();
  });

  it("is read from a full token set too", () => {
    expect(parseRetainedIdentity(serializeCredentials(credentials))).toEqual(identity);
  });

  it("is nothing without an ID token, or from a damaged secret", () => {
    expect(parseRetainedIdentity(serializeCredentials({ ...credentials, idToken: null }))).toBeNull();
    expect(parseRetainedIdentity(JSON.stringify({ clientId: "c", idToken: "i" }))).toBeNull();
    expect(parseRetainedIdentity(null)).toBeNull();
    expect(parseRetainedIdentity("")).toBeNull();
    expect(parseRetainedIdentity("not json")).toBeNull();
    expect(parseRetainedIdentity("[]")).toBeNull();
  });
});

describe("the moment before which a refresh is not expected", () => {
  it("is kept with the tokens when there is one", () => {
    const withMoment = { ...credentials, earliestRefreshAt: 1500 };

    expect(parseCredentials(serializeCredentials(withMoment))).toEqual(withMoment);
    expect(parseCredentials(JSON.stringify({ ...credentials, earliestRefreshAt: "soon" }))).toEqual(credentials);
  });
});

describe("isChatGptConnected", () => {
  const registration = { clientId: "oaiapp_abc", subject: "user-1", issuer: "https://auth.openai.com", email: null, name: null };
  const meta = (extra: Record<string, unknown> = {}) => withRegistration({}, { ...registration, ...extra });

  it("takes a registration and a secret", () => {
    expect(isChatGptConnected({ hasSecret: true, meta: meta() })).toBe(true);
    expect(isChatGptConnected({ hasSecret: false, meta: meta() })).toBe(false);
    expect(isChatGptConnected({ hasSecret: true, meta: {} })).toBe(false);
    expect(isChatGptConnected(null)).toBe(false);
  });

  it("does not take the secret left by a session that ended for a sign-in", () => {
    expect(isChatGptConnected({ hasSecret: true, meta: meta({ signedOut: true }) })).toBe(false);
  });
});

describe("registration", () => {
  const registration = {
    clientId: "oaiapp_abc",
    subject: "user-1",
    issuer: "https://auth.openai.com",
    email: "fede@example.com",
    name: "Fede",
  };

  it("lives in the account's meta beside whatever else is there", () => {
    const meta = withRegistration({ maxInputChars: 9000 }, registration);

    expect(meta).toEqual({ maxInputChars: 9000, chatgpt: registration });
    expect(readRegistration(meta)).toEqual(registration);
  });

  it("keeps the flags only when they are set", () => {
    expect(readRegistration(withRegistration({}, { ...registration, welcomed: true, needsConsent: true }))).toEqual({
      ...registration,
      welcomed: true,
      needsConsent: true,
    });
    expect(readRegistration({ chatgpt: { ...registration, welcomed: "yes" } })).toEqual(registration);
  });

  it("is absent for an account that never completed a sign-in", () => {
    expect(readRegistration({})).toBeNull();
    expect(readRegistration(null)).toBeNull();
    expect(readRegistration({ chatgpt: "oaiapp_abc" })).toBeNull();
    expect(readRegistration({ chatgpt: { clientId: "oaiapp_abc" } })).toBeNull();
  });
});

describe("chatGptCredentialMark", () => {
  it("is the same for renewed tokens and different for another sign-in", () => {
    const mark = chatGptCredentialMark({ secret: serializeCredentials(credentials) });
    const renewed = { ...credentials, accessToken: "at-2", refreshToken: "rt-2", expiresAt: 9000, savedAt: 8000 };

    expect(chatGptCredentialMark({ secret: serializeCredentials(renewed) })).toBe(mark);
    expect(chatGptCredentialMark({ secret: serializeCredentials({ ...credentials, subject: "user-2" }) })).not.toBe(mark);
    expect(chatGptCredentialMark({ secret: serializeCredentials({ ...credentials, clientId: "oaiapp_x" }) })).not.toBe(mark);
  });

  it("holds no token, and is null without credentials", () => {
    const mark = chatGptCredentialMark({ secret: serializeCredentials(credentials) })!;

    for (const secret of ["at-1", "rt-1", "id.token.1"]) expect(mark).not.toContain(secret);
    expect(chatGptCredentialMark({ secret: null })).toBeNull();
    expect(chatGptCredentialMark({ secret: "not json" })).toBeNull();
  });
});
