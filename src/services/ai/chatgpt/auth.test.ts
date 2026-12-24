import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiAccount } from "../types";

const { settings, accounts, updates, saves } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  accounts: new Map<string, import("../types").AiAccount>(),
  updates: [] as { id: string; changes: Record<string, unknown>; quiet: boolean }[],
  /** How many of the next writes to an account fail, as a locked database would make them. */
  saves: { failing: 0 },
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
  deleteSetting: vi.fn(async (key: string) => {
    settings.delete(key);
  }),
}));

vi.mock("@/services/db/aiAccounts", () => ({
  getAiAccount: vi.fn(async (id: string) => {
    const found = accounts.get(id);
    return found ? { ...found } : null;
  }),
  listAiAccounts: vi.fn(async () => [...accounts.values()].map((a) => ({ ...a }))),
  createAiAccount: vi.fn(async (input: Partial<AiAccount> & { kind: AiAccount["kind"]; label: string }) => {
    const account: AiAccount = {
      id: `acc-${accounts.size + 1}`,
      kind: input.kind,
      label: input.label,
      baseUrl: null,
      secret: input.secret ?? null,
      meta: input.meta ?? {},
      createdAt: 1,
    };
    accounts.set(account.id, account);
    return account;
  }),
  updateAiAccount: vi.fn(async (id: string, changes: Record<string, unknown>, opts: { quiet?: boolean } = {}) => {
    if (saves.failing > 0) {
      saves.failing--;
      throw new Error("database is locked");
    }
    updates.push({ id, changes, quiet: opts.quiet === true });
    const found = accounts.get(id);
    if (found) accounts.set(id, { ...found, ...changes } as AiAccount);
  }),
}));

import { FakeChatGpt, TEST_ENDPOINTS, createTestSigner, type TestSigner } from "@/test/chatgptFakes";
import { AiError } from "../errors";
import {
  ChatGptSignInError,
  buildAuthorizeUrl,
  callbackUri,
  getChatGptAccessToken,
  getHostId,
  markChatGptWelcomed,
  oauthErrorCode,
  pkceChallenge,
  randomToken,
  readCallback,
  readTokenResponse,
  resetChatGptAuthState,
  signInWithChatGpt,
  signOutChatGpt,
} from "./auth";
import { CHATGPT_ENDPOINTS } from "./config";
import {
  parseCredentials,
  parseRetainedIdentity,
  readRegistration,
  serializeCredentials,
  type ChatGptCredentials,
} from "./credentials";
import { getChatGptPlanPause, pauseChatGptPlan, resetChatGptPlanPauses } from "./pause";

const PLAN_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

let signer: TestSigner;
let fake: FakeChatGpt;
/** The pauses the code asked for; none of them is really waited. */
let waited: number[] = [];
/** Something to happen during those pauses (another window at work, say). */
let whileWaiting: () => void = () => {};

beforeAll(async () => {
  signer = await createTestSigner();
});

beforeEach(() => {
  settings.clear();
  accounts.clear();
  updates.length = 0;
  saves.failing = 0;
  waited = [];
  whileWaiting = () => {};
  resetChatGptAuthState();
  resetChatGptPlanPauses();
  fake = new FakeChatGpt(signer);
});

const env = () => ({
  endpoints: TEST_ENDPOINTS,
  transport: fake,
  now: fake.now,
  wait: async (ms: number) => {
    waited.push(ms);
    whileWaiting();
  },
});
const signIn = (options: Parameters<typeof signInWithChatGpt>[0] = {}) => signInWithChatGpt({ ...options, env: env() });

async function failure(run: Promise<unknown>): Promise<ChatGptSignInError> {
  try {
    await run;
  } catch (err) {
    if (err instanceof ChatGptSignInError) return err;
    throw err;
  }
  throw new Error("the sign-in was expected to fail");
}

async function aiFailure(run: Promise<unknown>): Promise<AiError> {
  try {
    await run;
  } catch (err) {
    if (err instanceof AiError) return err;
    throw err;
  }
  throw new Error("an AiError was expected");
}

function credentialsOf(id: string): ChatGptCredentials {
  const credentials = parseCredentials(accounts.get(id)?.secret);
  if (!credentials) throw new Error("the account has no credentials");
  return credentials;
}

describe("getHostId", () => {
  it("makes a urn:uuid once and gives the same one afterwards", async () => {
    const first = await getHostId();

    expect(first).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(settings.get("chatgpt_host_id")).toBe(first);

    resetChatGptAuthState();
    expect(await getHostId()).toBe(first);
  });

  it("replaces a saved value that is not a host id", async () => {
    settings.set("chatgpt_host_id", "something else");

    const id = await getHostId();

    expect(id).toMatch(/^urn:uuid:/);
    expect(settings.get("chatgpt_host_id")).toBe(id);
  });
});

describe("PKCE", () => {
  it("derives the S256 challenge of RFC 7636's example", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("makes verifiers of 43 URL-safe characters, different every time", () => {
    const a = randomToken();
    const b = randomToken();

    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });
});

describe("buildAuthorizeUrl", () => {
  const base = {
    hostId: "urn:uuid:11111111-2222-4333-8444-555555555555",
    redirectUri: callbackUri(1455),
    state: "state-1",
    nonce: "nonce-1",
    codeChallenge: "challenge-1",
  };

  it("asks for a new registration with exactly the documented parameters", () => {
    const url = new URL(buildAuthorizeUrl(CHATGPT_ENDPOINTS, { ...base, clientId: null }));

    expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect([...url.searchParams.entries()]).toEqual([
      ["client_id", "dynamic_agent_client"],
      ["agent_name_hint", "Velo Fedmor"],
      ["ext_agent_host_id", "urn:uuid:11111111-2222-4333-8444-555555555555"],
      ["response_type", "code"],
      ["redirect_uri", "http://127.0.0.1:1455/auth/callback"],
      ["scope", PLAN_SCOPES],
      ["resource", "https://api.openai.com/v1"],
      ["state", "state-1"],
      ["nonce", "nonce-1"],
      ["code_challenge_method", "S256"],
      ["code_challenge", "challenge-1"],
    ]);
  });

  it("percent-encodes the values (no plus signs for spaces)", () => {
    const url = buildAuthorizeUrl(CHATGPT_ENDPOINTS, { ...base, clientId: null });

    expect(url).toContain("agent_name_hint=Velo%20Fedmor");
    expect(url).toContain("redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback");
    expect(url).toContain("ext_agent_host_id=urn%3Auuid%3A11111111-2222-4333-8444-555555555555");
    expect(url).not.toContain("+");
  });

  it("reuses the issued client id, with the hints and without the app name", () => {
    const url = new URL(
      buildAuthorizeUrl(CHATGPT_ENDPOINTS, {
        ...base,
        redirectUri: callbackUri(51234),
        clientId: "oaiapp_abc",
        idTokenHint: "old.id.token",
        loginHint: "fede@example.com",
      }),
    );

    expect([...url.searchParams.keys()]).toEqual([
      "client_id",
      "ext_agent_host_id",
      "id_token_hint",
      "login_hint",
      "response_type",
      "redirect_uri",
      "scope",
      "resource",
      "state",
      "nonce",
      "code_challenge_method",
      "code_challenge",
    ]);
    expect(url.searchParams.get("client_id")).toBe("oaiapp_abc");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:51234/auth/callback");
    expect(url.searchParams.get("id_token_hint")).toBe("old.id.token");
    expect(url.searchParams.get("login_hint")).toBe("fede@example.com");
  });

  it("never sends hints or a consent request with a new registration", () => {
    const url = new URL(
      buildAuthorizeUrl(CHATGPT_ENDPOINTS, {
        ...base,
        clientId: null,
        idTokenHint: "old.id.token",
        loginHint: "fede@example.com",
        forceConsent: true,
      }),
    );

    expect(url.searchParams.has("id_token_hint")).toBe(false);
    expect(url.searchParams.has("login_hint")).toBe(false);
    expect(url.searchParams.has("prompt")).toBe(false);
  });

  it("asks for consent again only when told to", () => {
    const url = new URL(buildAuthorizeUrl(CHATGPT_ENDPOINTS, { ...base, clientId: "oaiapp_abc", forceConsent: true }));

    expect(url.searchParams.get("prompt")).toBe("consent");
  });
});

describe("readCallback", () => {
  const registering = { state: "s1", clientId: null };
  const returning = { state: "s1", clientId: "oaiapp_abc" };
  const reason = (params: Record<string, string>, pending: { state: string; clientId: string | null }) => {
    try {
      readCallback(params, pending);
    } catch (err) {
      return (err as ChatGptSignInError).reason;
    }
    return "accepted";
  };

  it("takes the issued client id of a new registration", () => {
    expect(readCallback({ code: "c1", state: "s1", client_id: "oaiapp_new", scope: "a b" }, registering)).toEqual({
      code: "c1",
      clientId: "oaiapp_new",
      registered: true,
      scope: "a b",
    });
  });

  it("keeps the saved client id when a returning sign-in leaves it out or repeats it", () => {
    expect(readCallback({ code: "c1", state: "s1" }, returning).clientId).toBe("oaiapp_abc");
    expect(readCallback({ code: "c1", state: "s1", client_id: "oaiapp_abc" }, returning)).toMatchObject({
      clientId: "oaiapp_abc",
      registered: false,
    });
  });

  it("rejects a callback with another state, before looking at anything else", () => {
    expect(reason({ code: "c1", state: "s2", client_id: "oaiapp_new" }, registering)).toBe("state");
    expect(reason({ code: "c1" }, registering)).toBe("state");
    expect(reason({ error: "access_denied", state: "s2" }, registering)).toBe("state");
    expect(reason({ code: "c1", state: "" }, { state: "", clientId: null })).toBe("state");
  });

  it("stops on an error parameter", () => {
    expect(reason({ error: "access_denied", state: "s1" }, registering)).toBe("denied");
    expect(reason({ error: "server_error", state: "s1", code: "c1" }, registering)).toBe("callback");
  });

  it("rejects a callback without a code", () => {
    expect(reason({ state: "s1", client_id: "oaiapp_new" }, registering)).toBe("callback");
  });

  it("treats a registration without an issued client id as incomplete", () => {
    expect(reason({ code: "c1", state: "s1" }, registering)).toBe("registration");
    expect(reason({ code: "c1", state: "s1", client_id: "dynamic_agent_client" }, registering)).toBe("registration");
  });

  it("rejects a returning sign-in answered for another client", () => {
    expect(reason({ code: "c1", state: "s1", client_id: "oaiapp_other" }, returning)).toBe("registration");
  });
});

describe("token endpoint answers", () => {
  it("reads a full answer and one with only the access token", () => {
    expect(
      readTokenResponse({
        access_token: "a",
        refresh_token: "r",
        id_token: "i",
        token_type: "Bearer",
        expires_in: 1800,
        scope: "x y",
        earliest_refresh_at: 1,
      }),
    ).toEqual({
      accessToken: "a",
      refreshToken: "r",
      idToken: "i",
      tokenType: "Bearer",
      expiresIn: 1800,
      scope: "x y",
      earliestRefreshAt: 1000,
    });
    expect(readTokenResponse({ access_token: "a" })).toEqual({
      accessToken: "a",
      refreshToken: null,
      idToken: null,
      tokenType: "Bearer",
      expiresIn: 3600,
      scope: null,
      earliestRefreshAt: null,
    });
  });

  it("reads the moment before which a refresh is not expected, however it is written", () => {
    const at = (value: unknown) => readTokenResponse({ access_token: "a", earliest_refresh_at: value })?.earliestRefreshAt;

    expect(at(1_800_000_300)).toBe(1_800_000_300_000);
    expect(at(1_800_000_300_000)).toBe(1_800_000_300_000);
    expect(at("1800000300")).toBe(1_800_000_300_000);
    expect(at("2027-01-15T08:05:00Z")).toBe(Date.parse("2027-01-15T08:05:00Z"));
    for (const nothing of [undefined, null, "", "soon", 0, -5, Number.NaN, {}, true]) expect(at(nothing)).toBeNull();
  });

  it("gives null when there is no access token", () => {
    expect(readTokenResponse({ error: "invalid_grant" })).toBeNull();
    expect(readTokenResponse(null)).toBeNull();
    expect(readTokenResponse("nope")).toBeNull();
  });

  it("finds the error code in either shape", () => {
    expect(oauthErrorCode({ error: "invalid_grant", error_description: "x" })).toBe("invalid_grant");
    expect(oauthErrorCode({ error: { code: "refresh_token_reused", message: "x" } })).toBe("refresh_token_reused");
    expect(oauthErrorCode("<html>")).toBeNull();
  });
});

describe("signInWithChatGpt", () => {
  it("registers the app, exchanges the code and saves the account with its tokens", async () => {
    const opened = vi.fn();

    const result = await signIn({ onBrowserOpened: opened });

    expect(result).toEqual({ accountId: "acc-1", kind: "chatgpt", created: true, email: "fede@example.com" });
    expect(opened).toHaveBeenCalledTimes(1);

    // The listener: the documented port first, then alternates; the callback path never changes.
    expect(fake.listens).toEqual([{ ports: [1455, 1456, 1457, 1458, 0], path: "/auth/callback" }]);

    const url = fake.authorizeUrls[0]!;
    expect(url.origin + url.pathname).toBe(TEST_ENDPOINTS.authorizeUrl);
    expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(url.searchParams.get("agent_name_hint")).toBe("Velo Fedmor");
    expect(url.searchParams.get("ext_agent_host_id")).toBe(settings.get("chatgpt_host_id"));
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
    expect(fake.waits).toEqual([{ port: 1455, state: url.searchParams.get("state"), timeoutSecs: 600 }]);

    // The exchange uses the issued id (never the registration entry point), and no secret.
    const [exchange] = fake.tokenRequests("authorization_code");
    expect(Object.keys(exchange!).sort()).toEqual(
      ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"].sort(),
    );
    expect(exchange).toMatchObject({
      client_id: "oaiapp_test_client",
      redirect_uri: "http://127.0.0.1:1455/auth/callback",
      resource: "https://api.openai.com/v1",
    });
    expect(await pkceChallenge(exchange!.code_verifier!)).toBe(url.searchParams.get("code_challenge"));

    const account = accounts.get("acc-1")!;
    expect(account.kind).toBe("chatgpt");
    expect(account.label).toBe("ChatGPT (fede@example.com)");
    expect(credentialsOf("acc-1")).toMatchObject({
      clientId: "oaiapp_test_client",
      subject: "user-123",
      refreshToken: fake.currentRefreshToken,
      tokenType: "Bearer",
      scopes: ["chatgpt.tokens.use.direct", "email", "offline_access", "openid", "profile", "resource.invoke"],
      expiresAt: fake.time + 3600_000,
    });
    expect(credentialsOf("acc-1").idToken).toBeTruthy();
    // The registration holds no token.
    expect(account.meta).toEqual({
      chatgpt: {
        clientId: "oaiapp_test_client",
        subject: "user-123",
        issuer: TEST_ENDPOINTS.issuer,
        email: "fede@example.com",
        name: "Fede",
      },
    });
    expect(JSON.stringify(account.meta)).not.toContain("access-");
    expect(settings.has("chatgpt_pending_registration")).toBe(false);
  });

  it("uses the port that was actually bound in the redirect and in the exchange", async () => {
    fake.port = 50123;

    await signIn();

    expect(fake.authorizeUrls[0]!.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:50123/auth/callback");
    expect(fake.tokenRequests("authorization_code")[0]!.redirect_uri).toBe("http://127.0.0.1:50123/auth/callback");
  });

  it("uses fresh state, nonce and verifier for every attempt", async () => {
    await signIn();
    await signOutChatGpt("acc-1", { env: env() });
    await signIn({ accountId: "acc-1" });

    const [first, second] = fake.authorizeUrls;
    for (const name of ["state", "nonce", "code_challenge"]) {
      expect(first!.searchParams.get(name)).not.toBe(second!.searchParams.get(name));
    }
  });

  it("stops without exchanging anything when the user refuses", async () => {
    fake.browser = (url) => ({ error: "access_denied", state: url.searchParams.get("state") ?? "" });

    const error = await failure(signIn());

    expect(error.reason).toBe("denied");
    expect(error.message).toBe("Hai scelto di non dare l'accesso: nessun account è stato collegato.");
    expect(fake.forms).toHaveLength(0);
    expect(accounts.size).toBe(0);
  });

  it("does not exchange the code of a callback with another state", async () => {
    fake.browser = (url) => ({ ...fake.approve(url), state: "forged" });

    expect((await failure(signIn())).reason).toBe("state");
    expect(fake.forms).toHaveLength(0);
    expect(accounts.size).toBe(0);
  });

  it("treats a registration that issued no client id as incomplete", async () => {
    fake.browser = (url) => {
      const { client_id: _issued, ...rest } = fake.approve(url);
      return rest;
    };

    expect((await failure(signIn())).reason).toBe("registration");
    expect(fake.forms).toHaveLength(0);
    expect(settings.has("chatgpt_pending_registration")).toBe(false);
  });

  it("keeps the issued client id when the code fails, and retries with it instead of registering again", async () => {
    fake.tokenOverride = () => ({ status: 400, body: { error: "invalid_grant" } });

    const error = await failure(signIn());

    expect(error.reason).toBe("exchange");
    expect(error.message).toBe("Il codice di accesso è scaduto o è già stato usato. Riprova.");
    expect(accounts.size).toBe(0);
    expect(JSON.parse(settings.get("chatgpt_pending_registration")!)).toMatchObject({ clientId: "oaiapp_test_client" });

    fake.tokenOverride = () => undefined;
    const result = await signIn();

    const retry = fake.authorizeUrls[1]!;
    expect(retry.searchParams.get("client_id")).toBe("oaiapp_test_client");
    expect(retry.searchParams.has("agent_name_hint")).toBe(false);
    expect(result.created).toBe(true);
    expect(credentialsOf(result.accountId).clientId).toBe("oaiapp_test_client");
    expect(settings.has("chatgpt_pending_registration")).toBe(false);
  });

  it("forgets a half-made registration after an hour", async () => {
    fake.tokenOverride = () => ({ status: 400, body: { error: "invalid_grant" } });
    await failure(signIn());
    fake.tokenOverride = () => undefined;
    fake.time += 61 * 60 * 1000;

    await signIn();

    expect(fake.authorizeUrls[1]!.searchParams.get("client_id")).toBe("dynamic_agent_client");
  });

  it("says the service is unreachable when the token endpoint does not answer or fails", async () => {
    fake.tokenOverride = () => {
      throw "Non riesco a raggiungere il servizio.";
    };
    expect((await failure(signIn())).reason).toBe("network");

    fake.tokenOverride = () => ({ status: 503, body: null });
    expect((await failure(signIn())).reason).toBe("network");
    expect(accounts.size).toBe(0);
  });

  it.each([
    ["another nonce", { nonce: "someone-elses" }],
    ["another audience", { aud: "oaiapp_other" }],
    ["another issuer", { iss: "https://evil.test" }],
    ["no subject", { sub: undefined }],
  ])("saves nothing when the ID token has %s, and revokes what it received", async (_name, change) => {
    fake.idTokenClaims = (claims) => ({ ...claims, ...change });

    const error = await failure(signIn());

    expect(error.reason).toBe("identity");
    expect(error.message).toBe("Non sono riuscito a verificare chi ha fatto l'accesso. Riprova.");
    expect(accounts.size).toBe(0);
    expect(fake.revoked).toEqual([fake.currentRefreshToken]);
  });

  it("points at the computer's clock when the ID token is already expired", async () => {
    fake.idTokenClaims = (claims) => ({ ...claims, exp: Math.floor(fake.time / 1000) - 60 });

    const error = await failure(signIn());

    expect(error.reason).toBe("identity");
    expect(error.message).toContain("data e ora del computer");
  });

  it("rejects an ID token signed by a key the issuer does not publish", async () => {
    const stranger = await createTestSigner(signer.kid);
    fake.keys = [stranger.publicJwk];

    const error = await failure(signIn());

    expect(error.reason).toBe("identity");
    expect(error.detail).toBe("signature");
    expect(accounts.size).toBe(0);
  });

  it("does not trust keys from a discovery document that speaks for another issuer", async () => {
    fake.discoveryIssuer = "https://evil.test";

    expect((await failure(signIn())).reason).toBe("network");
    expect(accounts.size).toBe(0);
  });

  it("refuses a sign-in without an ID token", async () => {
    fake.tokenOverride = () => ({ status: 200, body: { access_token: "a", refresh_token: "r", expires_in: 3600 } });

    expect((await failure(signIn())).reason).toBe("identity");
    expect(accounts.size).toBe(0);
  });

  it("does not save an account when the plan permission was not granted, and asks for consent next time", async () => {
    fake.grantedScope = "openid profile email offline_access";

    const error = await failure(signIn());

    expect(error.reason).toBe("no_plan");
    expect(error.message).toContain("senza il permesso di usare il piano ChatGPT");
    expect(accounts.size).toBe(0);
    expect(fake.revoked).toHaveLength(1);

    fake.grantedScope = PLAN_SCOPES;
    await signIn();

    const retry = fake.authorizeUrls[1]!;
    expect(retry.searchParams.get("client_id")).toBe("oaiapp_test_client");
    expect(retry.searchParams.get("prompt")).toBe("consent");
    expect(accounts.size).toBe(1);
  });

  it("goes by the callback's scopes when the token answer names none", async () => {
    fake.grantedScope = null;
    fake.browser = (url) => fake.approve(url, { scope: "openid profile email offline_access" });

    expect((await failure(signIn())).reason).toBe("no_plan");
    expect(accounts.size).toBe(0);
  });

  it("goes by the access token's own scopes when it is a JWT and the answer names none", async () => {
    fake.tokenOverride = async (fields) => {
      fake.tokenOverride = () => undefined;
      const answer = await fake.postForm(TEST_ENDPOINTS.tokenUrl, fields);
      const { scope: _scope, ...body } = answer.body as Record<string, unknown>;
      return { status: 200, body: { ...body, access_token: await signer.sign({ scp: ["openid", "email"] }) } };
    };

    expect((await failure(signIn())).reason).toBe("no_plan");
  });

  // RFC 6749, section 5.1: a token answer may leave `scope` out when it grants what was asked.
  it("takes what it asked for as granted when nothing in the answer names a scope", async () => {
    fake.grantedScope = null;

    const result = await signIn();

    expect(credentialsOf(result.accountId).scopes).toEqual(PLAN_SCOPES.split(" "));
  });

  it("registers afresh after a sign-in with a half-made registration never came back", async () => {
    fake.tokenOverride = () => ({ status: 400, body: { error: "invalid_grant" } });
    await failure(signIn());
    fake.tokenOverride = () => undefined;
    expect(settings.has("chatgpt_pending_registration")).toBe(true);

    // OpenAI shows an error page for the saved client id: the browser never comes back.
    fake.browser = () => null;
    const abort = new AbortController();
    const stuck = signIn({ signal: abort.signal, onBrowserOpened: () => abort.abort() });
    expect((await failure(stuck)).reason).toBe("cancelled");
    expect(settings.has("chatgpt_pending_registration")).toBe(false);

    fake.browser = (url) => fake.approve(url);
    await signIn();
    expect(fake.authorizeUrls.at(-1)!.searchParams.get("client_id")).toBe("dynamic_agent_client");
  });

  it("forgets a registration the token endpoint no longer knows, so the next sign-in registers again", async () => {
    await signIn();
    await signOutChatGpt("acc-1", { env: env() });
    fake.tokenOverride = () => ({ status: 401, body: { error: "invalid_client" } });

    const error = await failure(signIn({ accountId: "acc-1" }));

    expect(error.reason).toBe("client");
    expect(readRegistration(accounts.get("acc-1")!.meta)).toBeNull();

    fake.tokenOverride = () => undefined;
    fake.issuedClientId = "oaiapp_second";
    const result = await signIn({ accountId: "acc-1" });

    expect(fake.authorizeUrls.at(-1)!.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(result).toMatchObject({ accountId: "acc-1", created: false });
    expect(credentialsOf("acc-1").clientId).toBe("oaiapp_second");
    expect(readRegistration(accounts.get("acc-1")!.meta)?.clientId).toBe("oaiapp_second");
  });

  it("names the account after who is signed in, also when that changes", async () => {
    await signIn();
    expect(accounts.get("acc-1")!.label).toBe("ChatGPT (fede@example.com)");
    await signOutChatGpt("acc-1", { env: env() });

    fake.email = "federico@example.org";
    await signIn({ accountId: "acc-1" });
    expect(accounts.get("acc-1")!.label).toBe("ChatGPT (federico@example.org)");

    accounts.clear();
    fake.email = null;
    fake.issuedClientId = "oaiapp_other";
    const result = await signIn();
    expect(accounts.get(result.accountId)!.label).toBe("ChatGPT");
  });

  it("signs in again for a disconnected account with its saved client id, and no ID-token hint", async () => {
    await signIn();
    await signOutChatGpt("acc-1", { env: env() });
    expect(accounts.get("acc-1")!.secret).toBeNull();

    const result = await signIn({ accountId: "acc-1" });

    expect(result).toMatchObject({ accountId: "acc-1", created: false });
    const url = fake.authorizeUrls[1]!;
    expect(url.searchParams.get("client_id")).toBe("oaiapp_test_client");
    expect(url.searchParams.has("agent_name_hint")).toBe(false);
    expect(url.searchParams.get("login_hint")).toBe("fede@example.com");
    expect(url.searchParams.has("id_token_hint")).toBe(false);
    expect(url.searchParams.get("ext_agent_host_id")).toBe(fake.authorizeUrls[0]!.searchParams.get("ext_agent_host_id"));
    expect(accounts.size).toBe(1);
    expect(credentialsOf("acc-1").refreshToken).toBe(fake.currentRefreshToken);
  });

  it("sends the kept ID token as a hint while the account still has one", async () => {
    await signIn();
    const kept = credentialsOf("acc-1").idToken;

    await signIn({ accountId: "acc-1" });

    expect(fake.authorizeUrls[1]!.searchParams.get("id_token_hint")).toBe(kept);
  });

  it("does not replace an account's credentials with another person's sign-in", async () => {
    await signIn();
    const before = accounts.get("acc-1")!.secret;
    fake.subject = "user-999";

    const error = await failure(signIn({ accountId: "acc-1" }));

    expect(error.reason).toBe("other_account");
    expect(accounts.get("acc-1")!.secret).toBe(before);
  });

  it("rejects a returning sign-in that comes back for another client id", async () => {
    await signIn();
    fake.browser = (url) => ({ ...fake.approve(url), client_id: "oaiapp_other" });
    const exchanges = fake.tokenRequests("authorization_code").length;

    expect((await failure(signIn({ accountId: "acc-1" }))).reason).toBe("registration");
    expect(fake.tokenRequests("authorization_code")).toHaveLength(exchanges);
  });

  it("closes the listener and stops when the user cancels while the browser is open", async () => {
    fake.browser = () => null;
    const abort = new AbortController();
    const attempt = signIn({ signal: abort.signal, onBrowserOpened: () => abort.abort() });

    const error = await failure(attempt);

    expect(error.reason).toBe("cancelled");
    expect(error.message).toBe("Accesso annullato.");
    expect(fake.cancels).toEqual([1455]);
    expect(fake.forms).toHaveLength(0);
  });

  it("shows the listener's own sentence when the wait ends without a callback", async () => {
    fake.browser = () => null;
    const attempt = signIn();
    await vi.waitFor(() => expect(fake.authorizeUrls).toHaveLength(1));
    // What the Rust side answers when the time runs out.
    await fake.cancelCallback(1455);
    fake.cancels.length = 0;

    const error = await failure(attempt);

    expect(error.reason).toBe("callback");
    expect(error.message).toBe("Accesso annullato.");
  });

  it("says so when no port could be bound or the browser cannot be opened", async () => {
    fake.listenError = "Nessuna porta libera per completare l'accesso.";
    const noPort = await failure(signIn());
    expect(noPort.reason).toBe("browser");
    expect(noPort.message).toBe("Nessuna porta libera per completare l'accesso.");

    fake.listenError = null;
    fake.browserFails = true;
    const noBrowser = await failure(signIn());
    expect(noBrowser.reason).toBe("browser");
    // The listener does not stay open behind a browser that never opened.
    expect(fake.cancels).toEqual([1455]);
  });

  it("runs one sign-in at a time", async () => {
    fake.browser = () => null;
    const abort = new AbortController();
    const first = signIn({ signal: abort.signal });

    expect((await failure(signIn())).reason).toBe("busy");

    await vi.waitFor(() => expect(fake.authorizeUrls).toHaveLength(1));
    abort.abort();
    await failure(first);
    fake.browser = (url) => fake.approve(url);
    expect((await signIn()).created).toBe(true);
  });

  it("renews the same account when a new sign-in ends on a registration already saved", async () => {
    await signIn();
    // The pending registration of an interrupted attempt leads back to the same issued client.
    settings.set("chatgpt_pending_registration", JSON.stringify({ clientId: "oaiapp_test_client", savedAt: fake.time }));

    const result = await signIn();

    expect(result).toMatchObject({ accountId: "acc-1", created: false });
    expect(accounts.size).toBe(1);
  });
});

describe("getChatGptAccessToken", () => {
  const token = (options: { rejected?: string } = {}) => getChatGptAccessToken("acc-1", { ...options, env: env() });

  beforeEach(async () => {
    await signIn();
    updates.length = 0;
  });

  it("gives the saved token while it is good, without asking anyone", async () => {
    const saved = credentialsOf("acc-1").accessToken;

    expect(await token()).toBe(saved);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(0);
  });

  it("renews a token that is about to expire, and saves the rotated pair before giving it out", async () => {
    const before = credentialsOf("acc-1");
    fake.time += 3600_000 - 60_000;

    const renewed = await token();

    const [refresh] = fake.tokenRequests("refresh_token");
    // No scope: leaving it out keeps the grant as it is.
    expect(refresh).toEqual({
      grant_type: "refresh_token",
      client_id: "oaiapp_test_client",
      refresh_token: before.refreshToken,
      resource: "https://api.openai.com/v1",
    });

    const after = credentialsOf("acc-1");
    expect(renewed).toBe(after.accessToken);
    expect(renewed).not.toBe(before.accessToken);
    expect(after.refreshToken).toBe(fake.currentRefreshToken);
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(after.expiresAt).toBe(fake.time + 3600_000);
    // What does not come back with a refresh is kept.
    expect(after.idToken).toBe(before.idToken);
    expect(after.subject).toBe(before.subject);
    // A renewal is not a change of configuration.
    expect(updates).toEqual([{ id: "acc-1", changes: { secret: accounts.get("acc-1")!.secret }, quiet: true }]);
  });

  it("makes one refresh for callers that arrive together", async () => {
    fake.time += 3600_000;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    fake.tokenOverride = () => gate.then(() => undefined) as never;

    const calls = [token(), token(), token()];
    await vi.waitFor(() => expect(fake.tokenRequests("refresh_token")).toHaveLength(1));
    release();
    const tokens = await Promise.all(calls);

    expect(new Set(tokens).size).toBe(1);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
    expect(tokens[0]).toBe(credentialsOf("acc-1").accessToken);
  });

  it("uses the tokens another window saved instead of spending the refresh token again", async () => {
    const stale = credentialsOf("acc-1");
    fake.time += 3600_000;
    await token();
    const fresh = accounts.get("acc-1")!.secret;
    resetChatGptAuthState();

    // This window still believes the old pair; the saved account says otherwise.
    expect(await token()).toBe(credentialsOf("acc-1").accessToken);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
    expect(accounts.get("acc-1")!.secret).toBe(fresh);
    expect(stale.accessToken).not.toBe(credentialsOf("acc-1").accessToken);
  });

  it("recovers when another window used the refresh token first", async () => {
    fake.time += 3600_000;
    const old = credentialsOf("acc-1");
    // The other window's refresh lands while this one's request is on its way.
    fake.tokenOverride = async (fields) => {
      fake.tokenOverride = () => undefined;
      const answer = await fake.postForm(TEST_ENDPOINTS.tokenUrl, fields);
      const body = answer.body as Record<string, string>;
      accounts.set("acc-1", {
        ...accounts.get("acc-1")!,
        secret: serializeCredentials({
          ...old,
          accessToken: body.access_token!,
          refreshToken: body.refresh_token!,
          expiresAt: fake.time + 3600_000,
        }),
      });
      return { status: 400, body: { error: { code: "refresh_token_reused" } } };
    };

    expect(await token()).toBe(credentialsOf("acc-1").accessToken);
    expect(accounts.get("acc-1")!.secret).not.toBeNull();
  });

  it.each(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"])(
    "removes the tokens and asks to sign in again on %s",
    async (code) => {
      const before = credentialsOf("acc-1");
      fake.time += 3600_000;
      fake.tokenOverride = () => ({ status: 400, body: { error: code } });

      const error = await aiFailure(token());

      expect(error.code).toBe("AUTH_ERROR");
      expect(error.message).toBe("L'accesso a ChatGPT è scaduto. Apri le impostazioni e accedi di nuovo.");
      // No token is left: only who the account is, with the ID token of its sign-in.
      const secret = accounts.get("acc-1")!.secret!;
      expect(parseCredentials(secret)).toBeNull();
      expect(JSON.parse(secret)).toEqual({
        version: 1,
        clientId: "oaiapp_test_client",
        subject: "user-123",
        idToken: before.idToken,
      });
      // The registration stays, so the next sign-in reuses the client id; it says the session is over.
      expect(readRegistration(accounts.get("acc-1")!.meta)).toMatchObject({
        clientId: "oaiapp_test_client",
        signedOut: true,
      });
      // Losing the sign-in is a change the rest of the app must hear about.
      expect(updates.at(-1)).toMatchObject({ changes: { secret }, quiet: false });
      // From here on the account counts as one without a sign-in.
      expect((await aiFailure(token())).message).toBe(
        "Questo account non ha un accesso a ChatGPT. Apri le impostazioni e premi «Continua con ChatGPT».",
      );
      expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
    },
  );

  it("names the account to the next sign-in with the ID token of the session that ended", async () => {
    const before = credentialsOf("acc-1");
    fake.time += 3600_000;
    fake.tokenOverride = () => ({ status: 400, body: { error: "refresh_token_expired" } });
    await aiFailure(token());
    fake.tokenOverride = () => undefined;

    const result = await signIn({ accountId: "acc-1" });

    expect(result).toMatchObject({ accountId: "acc-1", created: false });
    const url = fake.authorizeUrls.at(-1)!;
    expect(url.searchParams.get("id_token_hint")).toBe(before.idToken);
    expect(url.searchParams.get("login_hint")).toBe("fede@example.com");
    expect(url.searchParams.get("client_id")).toBe("oaiapp_test_client");
    // Signed in again: tokens, and no note of an ended session.
    expect(credentialsOf("acc-1").refreshToken).toBe(fake.currentRefreshToken);
    expect(readRegistration(accounts.get("acc-1")!.meta)?.signedOut).toBeUndefined();
  });

  it("does not give as a hint an ID token kept for somebody else", async () => {
    fake.time += 3600_000;
    fake.tokenOverride = () => ({ status: 400, body: { error: "refresh_token_expired" } });
    await aiFailure(token());
    fake.tokenOverride = () => undefined;
    const account = accounts.get("acc-1")!;
    accounts.set("acc-1", {
      ...account,
      secret: JSON.stringify({ ...JSON.parse(account.secret!), subject: "someone-else" }),
    });

    await signIn({ accountId: "acc-1" });

    expect(fake.authorizeUrls.at(-1)!.searchParams.has("id_token_hint")).toBe(false);
  });

  it("removes what was kept of an ended session when the user disconnects", async () => {
    fake.time += 3600_000;
    fake.tokenOverride = () => ({ status: 400, body: { error: "refresh_token_expired" } });
    await aiFailure(token());
    const forms = fake.forms.length;

    expect(await signOutChatGpt("acc-1", { env: env() })).toEqual({ revoked: true });

    expect(accounts.get("acc-1")!.secret).toBeNull();
    expect(readRegistration(accounts.get("acc-1")!.meta)).toMatchObject({ clientId: "oaiapp_test_client" });
    expect(readRegistration(accounts.get("acc-1")!.meta)?.signedOut).toBeUndefined();
    // There was nothing left to revoke.
    expect(fake.forms.length).toBe(forms);
  });

  it("drops the registration too when the client itself is no longer known", async () => {
    fake.time += 3600_000;
    fake.tokenOverride = () => ({ status: 401, body: { error: "invalid_client" } });

    const error = await aiFailure(token());

    expect(error.code).toBe("AUTH_ERROR");
    expect(accounts.get("acc-1")!.secret).toBeNull();
    expect(readRegistration(accounts.get("acc-1")!.meta)).toBeNull();
  });

  it.each([
    ["the service does not answer", () => {
      throw "Non riesco a raggiungere il servizio.";
    }],
    ["the service fails", () => ({ status: 503, body: null })],
    ["the service is busy", () => ({ status: 429, body: null })],
  ])("keeps the sign-in when %s", async (_name, answer) => {
    fake.time += 3600_000;
    const before = accounts.get("acc-1")!.secret;
    fake.tokenOverride = answer as never;

    const error = await aiFailure(token());

    expect(error.code).toBe("NETWORK_ERROR");
    expect(accounts.get("acc-1")!.secret).toBe(before);

    fake.tokenOverride = () => undefined;
    expect(await token()).toBe(credentialsOf("acc-1").accessToken);
  });

  it("gets another token when the API refused the saved one", async () => {
    const refused = credentialsOf("acc-1").accessToken;

    const renewed = await token({ rejected: refused });

    expect(renewed).not.toBe(refused);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
    // The refusal of an old token does not spend the new one.
    expect(await token({ rejected: refused })).toBe(renewed);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
  });

  it("asks to sign in when the account has no sign-in, or no way to renew it", async () => {
    accounts.set("acc-1", { ...accounts.get("acc-1")!, secret: null });
    expect((await aiFailure(token())).code).toBe("AUTH_ERROR");

    const again = await signIn({ accountId: "acc-1" });
    accounts.set(again.accountId, {
      ...accounts.get(again.accountId)!,
      secret: serializeCredentials({ ...credentialsOf(again.accountId), refreshToken: null }),
    });
    fake.time += 3600_000;

    const error = await aiFailure(token());
    expect(error.code).toBe("AUTH_ERROR");
    expect(parseCredentials(accounts.get("acc-1")!.secret)).toBeNull();
    expect(parseRetainedIdentity(accounts.get("acc-1")!.secret)?.subject).toBe("user-123");
    expect(readRegistration(accounts.get("acc-1")!.meta)?.signedOut).toBe(true);
  });

  it("saves the renewed tokens at the second try when the first write fails", async () => {
    fake.time += 3600_000;
    saves.failing = 1;

    const renewed = await token();

    expect(renewed).toBe(credentialsOf("acc-1").accessToken);
    expect(credentialsOf("acc-1").refreshToken).toBe(fake.currentRefreshToken);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
    expect(waited).toEqual([150]);
  });

  it("keeps the renewed tokens when they cannot be saved, and never sends the spent refresh token again", async () => {
    const spent = credentialsOf("acc-1").refreshToken;
    const before = accounts.get("acc-1")!.secret;
    fake.time += 3600_000;
    saves.failing = Number.POSITIVE_INFINITY;

    const error = await aiFailure(token());

    // Not handed out: a token is used only once its pair is safely saved.
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.message).toBe(
      "Non sono riuscito a salvare su questo computer il rinnovo dell'accesso a ChatGPT. Riprova tra poco.",
    );
    expect(waited).toEqual([150, 600]);
    expect(accounts.get("acc-1")!.secret).toBe(before);

    // Still failing: the save is tried again, the token endpoint is not asked again.
    expect((await aiFailure(token())).code).toBe("NETWORK_ERROR");
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);

    // The database answers again: the pair kept meanwhile is saved and used.
    saves.failing = 0;
    const renewed = await token();

    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
    expect(fake.tokenRequests("refresh_token")[0]!.refresh_token).toBe(spent);
    expect(credentialsOf("acc-1").refreshToken).toBe(fake.currentRefreshToken);
    expect(renewed).toBe(credentialsOf("acc-1").accessToken);
    expect(readRegistration(accounts.get("acc-1")!.meta)?.signedOut).toBeUndefined();

    // And the session goes on from there as usual.
    fake.time += 3600_000;
    expect(await token()).toBe(credentialsOf("acc-1").accessToken);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(2);
  });

  it("drops the tokens it could not save once the account holds a newer sign-in", async () => {
    fake.time += 3600_000;
    saves.failing = Number.POSITIVE_INFINITY;
    await aiFailure(token());
    saves.failing = 0;

    // The user signed in again meanwhile (from another window, say).
    await signIn({ accountId: "acc-1" });
    const signedIn = credentialsOf("acc-1");
    fake.time += 3600_000;

    await token();

    const refreshes = fake.tokenRequests("refresh_token");
    expect(refreshes).toHaveLength(2);
    expect(refreshes[1]!.refresh_token).toBe(signedIn.refreshToken);
  });

  it("does not renew before the moment the token endpoint named, while the token still works", async () => {
    const saved = credentialsOf("acc-1");
    const store = (earliestRefreshAt: number | undefined) =>
      accounts.set("acc-1", {
        ...accounts.get("acc-1")!,
        secret: serializeCredentials({ ...saved, earliestRefreshAt }),
      });

    // One minute from the end, and a refresh is not expected for another thirty seconds.
    fake.time = saved.expiresAt - 60_000;
    store(fake.time + 30_000);
    expect(await token()).toBe(saved.accessToken);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(0);

    // A token the API refused is renewed all the same.
    expect(await token({ rejected: saved.accessToken })).not.toBe(saved.accessToken);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
  });

  it("renews near the end as before once that moment has passed, and keeps the new one it is given", async () => {
    const saved = credentialsOf("acc-1");
    fake.time = saved.expiresAt - 60_000;
    accounts.set("acc-1", {
      ...accounts.get("acc-1")!,
      secret: serializeCredentials({ ...saved, earliestRefreshAt: fake.time - 1 }),
    });

    expect(await token()).not.toBe(saved.accessToken);
    expect(fake.tokenRequests("refresh_token")).toHaveLength(1);
    // The fake names a moment five minutes after each answer.
    expect(credentialsOf("acc-1").earliestRefreshAt).toBe((Math.floor(fake.time / 1000) + 300) * 1000);
  });

  it("does not use an expired token because a refresh was not expected yet", async () => {
    const saved = credentialsOf("acc-1");
    fake.time = saved.expiresAt + 1;
    accounts.set("acc-1", {
      ...accounts.get("acc-1")!,
      secret: serializeCredentials({ ...saved, earliestRefreshAt: fake.time + 60_000 }),
    });

    expect(await token()).not.toBe(saved.accessToken);
  });

  it("ends the session when a renewal comes back without the plan permission", async () => {
    const before = credentialsOf("acc-1");
    fake.time += 3600_000;
    fake.grantedScope = "openid profile email offline_access";

    const error = await aiFailure(token());

    expect(error.code).toBe("AUTH_ERROR");
    expect(error.message).toBe(
      "Questo accesso non ha più il permesso di usare il piano ChatGPT. Apri le impostazioni e accedi di nuovo.",
    );
    // The tokens that came back are of no use here: revoked and not kept.
    expect(fake.revoked).toEqual([fake.currentRefreshToken]);
    expect(parseCredentials(accounts.get("acc-1")!.secret)).toBeNull();
    expect(parseRetainedIdentity(accounts.get("acc-1")!.secret)?.idToken).toBe(before.idToken);
    expect(readRegistration(accounts.get("acc-1")!.meta)).toMatchObject({ signedOut: true, needsConsent: true });

    // The next sign-in asks for the permission again.
    fake.grantedScope = PLAN_SCOPES;
    await signIn({ accountId: "acc-1" });
    expect(fake.authorizeUrls.at(-1)!.searchParams.get("prompt")).toBe("consent");
    expect(readRegistration(accounts.get("acc-1")!.meta)?.needsConsent).toBeUndefined();
  });

  it("keeps the session when a renewal does not say what was granted", async () => {
    fake.time += 3600_000;
    fake.grantedScope = null;

    expect(await token()).toBe(credentialsOf("acc-1").accessToken);
    expect(credentialsOf("acc-1").scopes).toContain("chatgpt.tokens.use.direct");
  });

  it("waits a moment for the tokens another window is saving, where the windows share no lock", async () => {
    fake.time += 3600_000;
    const old = credentialsOf("acc-1");
    let theirs: string | null = null;
    // The other window's refresh went first; its save lands a moment after this window's refusal.
    fake.tokenOverride = async (fields) => {
      fake.tokenOverride = () => undefined;
      const body = (await fake.postForm(TEST_ENDPOINTS.tokenUrl, fields)).body as Record<string, string>;
      theirs = serializeCredentials({
        ...old,
        accessToken: body.access_token!,
        refreshToken: body.refresh_token!,
        expiresAt: fake.time + 3600_000,
      });
      return { status: 400, body: { error: { code: "refresh_token_reused" } } };
    };
    whileWaiting = () => {
      if (waited.length === 2) accounts.set("acc-1", { ...accounts.get("acc-1")!, secret: theirs });
    };

    expect(await token()).toBe(parseCredentials(theirs)!.accessToken);
    expect(waited).toEqual([150, 450]);
    expect(accounts.get("acc-1")!.secret).toBe(theirs);
  });

  it("does not wait where the windows share the lock: nobody else can be half way through", async () => {
    const request = vi.fn(async (_name: string, work: () => Promise<unknown>) => work());
    vi.stubGlobal("navigator", { locks: { request } });
    try {
      fake.time += 3600_000;
      fake.tokenOverride = () => ({ status: 400, body: { error: "refresh_token_reused" } });

      expect((await aiFailure(token())).code).toBe("AUTH_ERROR");

      expect(waited).toEqual([]);
      expect(request).toHaveBeenCalledWith("velo-chatgpt-session-acc-1", expect.any(Function));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lifts the pause of a used-up plan when the session ends or begins again", async () => {
    const cause = { reason: "usage_limit" as const, code: "QUOTA_EXCEEDED" as const, message: "Limite." };
    pauseChatGptPlan("acc-1", cause);
    await signIn({ accountId: "acc-1" });
    expect(getChatGptPlanPause("acc-1")).toBeNull();

    pauseChatGptPlan("acc-1", cause);
    await signOutChatGpt("acc-1", { env: env() });
    expect(getChatGptPlanPause("acc-1")).toBeNull();
  });

  it("does not read another kind of account as a ChatGPT one", async () => {
    accounts.set("acc-1", { ...accounts.get("acc-1")!, kind: "openai" });

    expect((await aiFailure(token())).code).toBe("AUTH_ERROR");
  });
});

describe("signOutChatGpt", () => {
  beforeEach(async () => {
    await signIn();
  });

  it("revokes the refresh token and removes the tokens, keeping who the account is", async () => {
    const refreshToken = credentialsOf("acc-1").refreshToken;

    const result = await signOutChatGpt("acc-1", { env: env() });

    expect(result).toEqual({ revoked: true });
    expect(fake.forms.at(-1)).toEqual({
      url: "https://auth.test/api/accounts/oauth/revoke",
      fields: { token: refreshToken, token_type_hint: "refresh_token", client_id: "oaiapp_test_client" },
    });
    expect(accounts.get("acc-1")!.secret).toBeNull();
    expect(readRegistration(accounts.get("acc-1")!.meta)).toMatchObject({
      clientId: "oaiapp_test_client",
      subject: "user-123",
    });
    expect(settings.has("chatgpt_host_id")).toBe(true);
  });

  it("removes the tokens anyway when the revocation is not confirmed, and says so", async () => {
    fake.revokeAnswer = "unreachable";

    const result = await signOutChatGpt("acc-1", { attempts: 1, env: env() });

    expect(result).toEqual({ revoked: false });
    expect(accounts.get("acc-1")!.secret).toBeNull();
  });

  it("does not wait for ever for a service that never answers", async () => {
    fake.postForm = () => new Promise(() => {});

    const result = await signOutChatGpt("acc-1", { timeoutMs: 20, env: env() });

    expect(result).toEqual({ revoked: false });
    expect(accounts.get("acc-1")!.secret).toBeNull();
  });

  it("does not retry a revocation the endpoint turned down", async () => {
    fake.revokeAnswer = { status: 400, body: { error: "invalid_request" } };
    const before = fake.forms.length;

    expect(await signOutChatGpt("acc-1", { env: env() })).toEqual({ revoked: false });
    expect(fake.forms.length - before).toBe(1);
  });

  it("has nothing to revoke for an account that is already disconnected", async () => {
    await signOutChatGpt("acc-1", { env: env() });
    const before = fake.forms.length;

    expect(await signOutChatGpt("acc-1", { env: env() })).toEqual({ revoked: true });
    expect(fake.forms.length).toBe(before);
  });
});

describe("markChatGptWelcomed", () => {
  it("records once that the notice was dismissed, and survives a later sign-in", async () => {
    await signIn();

    await markChatGptWelcomed("acc-1");
    expect(readRegistration(accounts.get("acc-1")!.meta)?.welcomed).toBe(true);

    updates.length = 0;
    await markChatGptWelcomed("acc-1");
    expect(updates).toHaveLength(0);

    await signOutChatGpt("acc-1", { env: env() });
    await signIn({ accountId: "acc-1" });
    expect(readRegistration(accounts.get("acc-1")!.meta)?.welcomed).toBe(true);
  });
});
