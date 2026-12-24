// @vitest-environment node
//
// The whole path over real HTTP on this computer: sign-in (authorize redirect,
// loopback callback, code exchange, ID token checked against the published
// keys), then the real router and the real ChatGPT provider streaming from a
// fake Responses endpoint, token renewal with rotation, and the fall to the
// next step when the plan runs out. Only the database is replaced, and the
// loopback listener (Rust in the app) is a small Node server here.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiError } from "../errors";
import type { AiAccount } from "../types";

const { settings, accounts } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  accounts: new Map<string, import("../types").AiAccount>(),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
  deleteSetting: vi.fn(async (key: string) => {
    settings.delete(key);
  }),
  bumpDayCounter: vi.fn(async (key: string, day: string) => {
    const [savedDay, count] = (settings.get(key) ?? "").split(":");
    settings.set(key, `${day}:${savedDay === day ? Number(count) + 1 : 1}`);
  }),
  readDayCounter: (raw: string | null, day: string) =>
    raw?.startsWith(`${day}:`) ? Number(raw.slice(day.length + 1)) || 0 : 0,
}));

vi.mock("@/services/db/aiAccounts", () => ({
  getAiAccount: vi.fn(async (id: string) => {
    const found = accounts.get(id);
    return found ? { ...found } : null;
  }),
  listAiAccounts: vi.fn(async () => [...accounts.values()].map((a) => ({ ...a }))),
  createAiAccount: vi.fn(async (input: { kind: AiAccount["kind"]; label: string; secret?: string; meta?: AiAccount["meta"] }) => {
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
  updateAiAccount: vi.fn(async (id: string, changes: Partial<AiAccount>) => {
    const found = accounts.get(id);
    if (found) accounts.set(id, { ...found, ...changes });
  }),
}));

import { createTestSigner, sha256Base64Url, type TestSigner } from "@/test/chatgptFakes";
import { resetAiStatusStore } from "@/stores/aiStatusStore";
import { clearProviderClients } from "../providerManager";
import { registerAiProvider } from "../providers/registry";
import { resetAiRouterState, runAi } from "../router";
import { getChatGptAccessToken, resetChatGptAuthState, signInWithChatGpt, signOutChatGpt } from "./auth";
import type { ChatGptEnv, ChatGptTransport, FormResponse } from "./config";
import { chatGptCredentialMark, parseCredentials, parseRetainedIdentity, readRegistration } from "./credentials";
import { CHATGPT_PLAN_PAUSE_MS, getChatGptPlanNotice, resetChatGptPlanPauses } from "./pause";
import { createChatGptProvider } from "./provider";

const clock = { t: 1_800_000_000_000 };

type ResponsesMode = "ok" | "limit" | "limit-mid-stream" | "not-eligible";

interface ResponsesCall {
  authorization: string | undefined;
  body: Record<string, unknown>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw;
}

/** OpenAI's two hosts in one server: the sign-in endpoints and the API. */
class FakeOpenAi {
  mode: ResponsesMode = "ok";
  pieces = ["Ciao", ", ", "Fede"];
  expiresIn = 3600;
  issuedClientId = "oaiapp_integration";

  authorizeRequests: URL[] = [];
  tokenForms: Record<string, string>[] = [];
  revokedTokens: string[] = [];
  responses: ResponsesCall[] = [];
  modelLists = 0;

  private codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; nonce: string }>();
  private accessTokens = new Map<string, number>();
  private refreshTokens = new Map<string, boolean>();
  private counter = 0;
  private server: Server;

  constructor(private signer: TestSigner) {
    this.server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  reset(): void {
    this.mode = "ok";
    this.authorizeRequests = [];
    this.tokenForms = [];
    this.revokedTokens = [];
    this.responses = [];
    this.modelLists = 0;
    this.codes.clear();
    this.accessTokens.clear();
    this.refreshTokens.clear();
    this.counter = 0;
  }

  forgetAccessTokens(): void {
    this.accessTokens.clear();
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private bearerIsGood(req: IncomingMessage): boolean {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const expiry = this.accessTokens.get(token);
    return expiry !== undefined && expiry > clock.t;
  }

  private async issue(clientId: string, nonce: string | null): Promise<Record<string, unknown>> {
    const n = ++this.counter;
    const accessToken = `access-${n}`;
    const refreshToken = `refresh-${n}`;
    this.accessTokens.set(accessToken, clock.t + this.expiresIn * 1000);
    for (const token of this.refreshTokens.keys()) this.refreshTokens.set(token, false);
    this.refreshTokens.set(refreshToken, true);

    const seconds = Math.floor(clock.t / 1000);
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: this.expiresIn,
      scope: "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke",
      earliest_refresh_at: seconds + 300,
      ...(nonce === null
        ? {}
        : {
            id_token: await this.signer.sign({
              iss: this.url,
              aud: clientId,
              sub: "user-integration",
              iat: seconds,
              exp: seconds + 3600,
              nonce,
              email: "fede@example.com",
              email_verified: true,
              name: "Fede",
            }),
          }),
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);

    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return this.json(res, 200, {
        issuer: this.url,
        jwks_uri: `${this.url}/.well-known/jwks.json`,
        revocation_endpoint: `${this.url}/api/accounts/oauth/revoke`,
      });
    }
    if (req.method === "GET" && url.pathname === "/.well-known/jwks.json") {
      return this.json(res, 200, { keys: [this.signer.publicJwk] });
    }

    // The browser step: the user is already signed in and approves at once.
    if (req.method === "GET" && url.pathname === "/api/accounts/authorize") {
      this.authorizeRequests.push(url);
      const requested = url.searchParams.get("client_id") ?? "";
      const registering = requested === "dynamic_agent_client";
      const clientId = registering ? this.issuedClientId : requested;
      const code = `code-${++this.counter}`;
      this.codes.set(code, {
        clientId,
        redirectUri: url.searchParams.get("redirect_uri") ?? "",
        challenge: url.searchParams.get("code_challenge") ?? "",
        nonce: url.searchParams.get("nonce") ?? "",
      });
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      if (registering) back.searchParams.set("client_id", clientId);
      res.writeHead(302, { Location: back.toString() });
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/oauth/token") {
      const form = Object.fromEntries(new URLSearchParams(await readBody(req)));
      this.tokenForms.push(form);
      if (req.headers["content-type"] !== "application/x-www-form-urlencoded") {
        return this.json(res, 400, { error: "invalid_request" });
      }
      if (form.resource !== "https://api.openai.com/v1") return this.json(res, 400, { error: "invalid_target" });

      if (form.grant_type === "authorization_code") {
        const issued = this.codes.get(form.code ?? "");
        this.codes.delete(form.code ?? "");
        const pkceOk = issued && (await sha256Base64Url(form.code_verifier ?? "")) === issued.challenge;
        if (!issued || !pkceOk || form.client_id !== issued.clientId || form.redirect_uri !== issued.redirectUri) {
          return this.json(res, 400, { error: "invalid_grant" });
        }
        return this.json(res, 200, await this.issue(issued.clientId, issued.nonce));
      }
      if (form.grant_type === "refresh_token") {
        const current = this.refreshTokens.get(form.refresh_token ?? "");
        if (current === undefined || form.client_id !== this.issuedClientId) {
          return this.json(res, 400, { error: "invalid_grant" });
        }
        if (!current) return this.json(res, 400, { error: { code: "refresh_token_reused", message: "reused" } });
        // Slow enough for callers that arrive together to overlap.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return this.json(res, 200, await this.issue(this.issuedClientId, null));
      }
      return this.json(res, 400, { error: "unsupported_grant_type" });
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/oauth/revoke") {
      const form = Object.fromEntries(new URLSearchParams(await readBody(req)));
      if (form.token) {
        this.revokedTokens.push(form.token);
        this.refreshTokens.delete(form.token);
      }
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/models") {
      this.modelLists += 1;
      if (!this.bearerIsGood(req)) return this.json(res, 401, { detail: "Invalid bearer token" });
      return this.json(res, 200, {
        models: [
          { slug: "gpt-plan", display_name: "GPT Plan", visibility: "list" },
          { slug: "gpt-internal", display_name: "Internal", visibility: "hide" },
        ],
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/responses") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      this.responses.push({ authorization: req.headers.authorization, body });
      if (!this.bearerIsGood(req)) return this.json(res, 401, { detail: "Invalid bearer token" });
      if (this.mode === "limit") {
        return this.json(res, 429, {
          error: { code: "subscription_sharing_usage_limit_exceeded", message: "Usage limit reached" },
        });
      }
      if (this.mode === "not-eligible") {
        return this.json(res, 403, {
          error: { code: "subscription_sharing_user_not_eligible", message: "Not eligible" },
        });
      }

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const send = (payload: Record<string, unknown>) =>
        res.write(`event: ${String(payload.type)}\ndata: ${JSON.stringify(payload)}\n\n`);
      send({ type: "response.created", response: { id: "resp_1" } });
      for (const [index, piece] of this.pieces.entries()) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        send({ type: "response.output_text.delta", delta: piece });
        if (this.mode === "limit-mid-stream" && index === 0) {
          send({
            type: "response.failed",
            response: { status: "failed", error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } },
          });
          res.end();
          return;
        }
      }
      send({ type: "response.completed", response: { id: "resp_1", status: "completed" } });
      res.end();
      return;
    }

    this.json(res, 404, { detail: "not found" });
  }
}

/** What the Rust commands do in the app: a listener on a free port that waits for the callback with the right state. */
function loopbackTransport(): ChatGptTransport & { listening: () => boolean } {
  let server: Server | null = null;
  let waiter: { state: string; resolve: (params: Record<string, string>) => void; reject: (reason: unknown) => void } | null =
    null;
  const close = () => {
    server?.close();
    server = null;
  };

  return {
    listening: () => server !== null,
    fetch: (input, init) => globalThis.fetch(input, init),
    async postForm(url, fields): Promise<FormResponse> {
      const res = await globalThis.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(fields).toString(),
      });
      const text = await res.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text.slice(0, 500);
      }
      return { status: res.status, body };
    },
    async listen(_ports, path) {
      const listener = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const params = Object.fromEntries(url.searchParams);
        if (req.method !== "GET" || url.pathname !== path) {
          res.writeHead(404).end();
          return;
        }
        if (!waiter || params.state !== waiter.state) {
          res.writeHead(400).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<p>Ci siamo quasi.</p>");
        waiter.resolve(params);
        waiter = null;
        close();
      });
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      server = listener;
      return (listener.address() as AddressInfo).port;
    },
    waitForCallback(_port, state) {
      return new Promise((resolve, reject) => {
        waiter = { state, resolve, reject };
      });
    },
    async cancelCallback() {
      waiter?.reject("Accesso annullato.");
      waiter = null;
      close();
    },
    // The browser: it follows the redirect from the authorize page to the loopback address.
    async openUrl(url) {
      const res = await globalThis.fetch(url, { redirect: "follow" });
      await res.text();
    },
  };
}

let openai: FakeOpenAi;
let transport: ReturnType<typeof loopbackTransport>;
let env: ChatGptEnv;
const backupCalls: string[] = [];

const request = {
  system: "Sei un assistente per la posta.",
  messages: [{ role: "user" as const, content: "Saluta Fede." }],
  maxTokens: 400,
};
const task = { feature: "integration", tier: "interactive" as const };

function useLine(...steps: [string, string][]) {
  settings.set("ai_line", JSON.stringify(steps.map(([accountId, model]) => ({ accountId, model }))));
}

async function signIn(): Promise<string> {
  const result = await signInWithChatGpt({ env });
  useLine([result.accountId, "gpt-plan"], ["backup", "backup-model"]);
  return result.accountId;
}

beforeAll(async () => {
  openai = new FakeOpenAi(await createTestSigner());
  await openai.start();

  // The app reaches OpenAI through Tauri's HTTP plugin and Rust; here Node's own fetch does.
  registerAiProvider(
    "chatgpt",
    async (account, model) =>
      createChatGptProvider({
        accountId: account.id,
        model,
        apiBaseUrl: `${openai.url}/v1`,
        fetch: globalThis.fetch,
        getAccessToken: (options) => getChatGptAccessToken(account.id, { ...options, env }),
        now: () => clock.t,
      }),
    { credentialMark: chatGptCredentialMark },
  );
  // The step after ChatGPT on the line.
  registerAiProvider(
    "ollama",
    async () => ({
      async generate(req) {
        backupCalls.push(req.messages[0]?.content ?? "");
        req.onDelta?.("Risposta di riserva");
        return "Risposta di riserva";
      },
      listModels: async () => [],
      check: async () => ({ ok: true as const }),
    }),
    { requiresSecret: false },
  );
});

afterAll(async () => {
  await openai.stop();
});

beforeEach(() => {
  clock.t = 1_800_000_000_000;
  openai.reset();
  settings.clear();
  accounts.clear();
  accounts.set("backup", { id: "backup", kind: "ollama", label: "Riserva", baseUrl: null, secret: null, meta: {}, createdAt: 2 });
  backupCalls.length = 0;
  transport = loopbackTransport();
  env = {
    endpoints: {
      issuer: openai.url,
      authorizeUrl: `${openai.url}/api/accounts/authorize`,
      tokenUrl: `${openai.url}/api/accounts/oauth/token`,
      discoveryUrl: `${openai.url}/.well-known/openid-configuration`,
      apiBaseUrl: `${openai.url}/v1`,
    },
    transport,
    now: () => clock.t,
    wait: async () => {},
  };
  resetChatGptAuthState();
  resetChatGptPlanPauses();
  resetAiRouterState();
  resetAiStatusStore();
  clearProviderClients();
});

describe("Sign in with ChatGPT over real HTTP", () => {
  it("signs in through the browser redirect and the loopback callback", async () => {
    const accountId = await signIn();

    const [authorize] = openai.authorizeRequests;
    expect(authorize!.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(authorize!.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(authorize!.searchParams.get("code_challenge_method")).toBe("S256");
    expect(openai.tokenForms).toHaveLength(1);
    expect(openai.tokenForms[0]).toMatchObject({ grant_type: "authorization_code", client_id: "oaiapp_integration" });
    expect(openai.tokenForms[0]).not.toHaveProperty("client_secret");

    const account = accounts.get(accountId)!;
    expect(account.kind).toBe("chatgpt");
    expect(parseCredentials(account.secret)).toMatchObject({
      clientId: "oaiapp_integration",
      subject: "user-integration",
      accessToken: "access-2",
      refreshToken: "refresh-2",
    });
    // The listener is gone once the callback was served.
    expect(transport.listening()).toBe(false);
  });

  it("answers through the router, streaming, with a request the plan route accepts", async () => {
    await signIn();
    const pieces: string[] = [];

    const result = await runAi(task, { ...request, onDelta: (piece) => pieces.push(piece) });

    expect(result.text).toBe("Ciao, Fede");
    expect(pieces).toEqual(["Ciao", ", ", "Fede"]);
    expect(result.servedBy).toMatchObject({ kind: "chatgpt", model: "gpt-plan" });
    expect(result.attempts).toEqual([]);

    const [call] = openai.responses;
    expect(call!.authorization).toBe("Bearer access-2");
    expect(call!.body).toEqual({
      model: "gpt-plan",
      instructions: "Sei un assistente per la posta.",
      input: [{ role: "user", content: "Saluta Fede." }],
      store: false,
      stream: true,
    });
    expect(backupCalls).toHaveLength(0);
  });

  it("lists the account's own models", async () => {
    const accountId = await signIn();
    const provider = createChatGptProvider({
      accountId,
      model: "",
      apiBaseUrl: `${openai.url}/v1`,
      fetch: globalThis.fetch,
      getAccessToken: (options) => getChatGptAccessToken(accountId, { ...options, env }),
    });

    expect(await provider.listModels()).toEqual([{ id: "gpt-plan", label: "GPT Plan" }]);
    expect(await provider.check()).toEqual({ ok: true });
  });

  it("renews an expired token once for requests that arrive together, and saves the rotated pair", async () => {
    const accountId = await signIn();
    clock.t += 3600_000;

    const [first, second] = await Promise.all([runAi(task, request), runAi(task, request)]);

    expect(first.text).toBe("Ciao, Fede");
    expect(second.text).toBe("Ciao, Fede");
    const refreshes = openai.tokenForms.filter((form) => form.grant_type === "refresh_token");
    expect(refreshes).toEqual([
      {
        grant_type: "refresh_token",
        client_id: "oaiapp_integration",
        refresh_token: "refresh-2",
        resource: "https://api.openai.com/v1",
      },
    ]);
    expect(openai.responses.map((call) => call.authorization)).toEqual(["Bearer access-3", "Bearer access-3"]);
    expect(parseCredentials(accounts.get(accountId)!.secret)).toMatchObject({
      accessToken: "access-3",
      refreshToken: "refresh-3",
      expiresAt: clock.t + 3600_000,
    });
    expect(backupCalls).toHaveLength(0);
  });

  it("goes on to the next step when the plan is used up, and leaves ChatGPT alone for a while", async () => {
    const accountId = await signIn();
    openai.mode = "limit";

    const result = await runAi(task, request);

    expect(result.text).toBe("Risposta di riserva");
    expect(result.servedBy.accountId).toBe("backup");
    expect(result.attempts).toMatchObject([{ accountId, error: "QUOTA_EXCEEDED" }]);
    expect(openai.responses).toHaveLength(1);

    // The plan is back, but the pause holds: no request is spent on finding out.
    openai.mode = "ok";
    expect((await runAi(task, request)).servedBy.accountId).toBe("backup");
    expect(openai.responses).toHaveLength(1);

    // Renewing the tokens (the settings page checking the account, say) does not end the pause.
    clock.t += 3600_000;
    await getChatGptAccessToken(accountId, { env });
    expect(parseCredentials(accounts.get(accountId)!.secret)?.accessToken).toBe("access-3");
    expect((await runAi(task, request)).servedBy.accountId).toBe("backup");
    expect(openai.responses).toHaveLength(1);
  });

  it("goes on to the next step when the plan runs out in the middle of an answer", async () => {
    const accountId = await signIn();
    openai.mode = "limit-mid-stream";

    const result = await runAi(task, request);

    expect(result.servedBy.accountId).toBe("backup");
    expect(result.attempts).toMatchObject([{ accountId, error: "QUOTA_EXCEEDED" }]);
  });

  it("gets a new token when the API refuses the saved one, and repeats the request", async () => {
    const accountId = await signIn();
    // The access token was withdrawn at OpenAI; the app still believes it good.
    openai.forgetAccessTokens();

    const result = await runAi(task, request);

    expect(result.text).toBe("Ciao, Fede");
    expect(result.servedBy.accountId).toBe(accountId);
    expect(openai.responses.map((call) => call.authorization)).toEqual(["Bearer access-2", "Bearer access-3"]);
    expect(openai.tokenForms.at(-1)).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-2" });
    expect(parseCredentials(accounts.get(accountId)!.secret)?.refreshToken).toBe("refresh-3");
  });

  it("asks for a new sign-in when the session was ended at OpenAI, and uses the next step meanwhile", async () => {
    const accountId = await signIn();
    // The user removed the app in ChatGPT's settings: no token of this session works any more.
    openai.reset();
    const stale = parseCredentials(accounts.get(accountId)!.secret)!;

    const result = await runAi(task, request);

    expect(result.servedBy.accountId).toBe("backup");
    expect(result.attempts).toMatchObject([{ accountId, error: "AUTH_ERROR" }]);
    expect(openai.responses.map((call) => call.authorization)).toEqual([`Bearer ${stale.accessToken}`]);
    expect(openai.tokenForms).toMatchObject([{ grant_type: "refresh_token", refresh_token: stale.refreshToken }]);
    // The tokens are gone from this computer; the account stays, to sign in again.
    const left = accounts.get(accountId)!;
    expect(parseCredentials(left.secret)).toBeNull();
    expect(left.secret).not.toContain(stale.accessToken);
    expect(left.secret).not.toContain(stale.refreshToken!);
    expect(readRegistration(left.meta)?.signedOut).toBe(true);

    // Until then the router does not even try it.
    const later = await runAi(task, request);
    expect(later.attempts).toMatchObject([{ accountId, error: "NOT_CONFIGURED" }]);
    expect(openai.responses).toHaveLength(1);
    expect(openai.tokenForms).toHaveLength(1);

    // The next sign-in tells OpenAI which account it is for.
    const again = await signInWithChatGpt({ accountId, env });
    expect(again).toMatchObject({ accountId, created: false });
    expect(openai.authorizeRequests.at(-1)!.searchParams.get("id_token_hint")).toBe(
      parseRetainedIdentity(left.secret)!.idToken,
    );
    expect((await runAi(task, request)).servedBy.accountId).toBe(accountId);
  });

  it("sends nothing more to OpenAI while the plan is used up, with ChatGPT alone on the line", async () => {
    const accountId = await signIn();
    useLine([accountId, "gpt-plan"]);
    settings.set("ai_background_line", JSON.stringify([{ accountId, model: "gpt-plan" }]));
    openai.mode = "limit";

    // No other step to fall to: the router tries the account at every request.
    for (let i = 0; i < 5; i++) {
      const error = (await runAi(task, request).catch((err: unknown) => err)) as AiError;
      expect(error.code).toBe("QUOTA_EXCEEDED");
      expect(error.message).toContain("Impostazioni → Utilizzo");
    }
    // The automatic jobs too.
    for (let i = 0; i < 20; i++) {
      const error = (await runAi({ feature: "list_summaries", tier: "background" }, request).catch(
        (err: unknown) => err,
      )) as AiError;
      expect(error.code).toBe("QUOTA_EXCEEDED");
    }

    // One request found the limit; no other carried the text of a mail there.
    expect(openai.responses).toHaveLength(1);
    // And the user was told once, not twenty-five times.
    expect(getChatGptPlanNotice()).toMatchObject({ accountId, reason: "usage_limit" });

    // When the pause is over one request goes out to see; the plan is back.
    openai.mode = "ok";
    clock.t += CHATGPT_PLAN_PAUSE_MS;
    expect((await runAi(task, request)).text).toBe("Ciao, Fede");
    expect(openai.responses).toHaveLength(2);
    expect(getChatGptPlanNotice()).toBeNull();
    expect((await runAi(task, request)).text).toBe("Ciao, Fede");
    expect(openai.responses).toHaveLength(3);
  });

  it("stops asking too when the account may not use the plan from other apps", async () => {
    const accountId = await signIn();
    useLine([accountId, "gpt-plan"]);
    openai.mode = "not-eligible";

    for (let i = 0; i < 4; i++) {
      const error = (await runAi(task, request).catch((err: unknown) => err)) as AiError;
      expect(error.code).toBe("AUTH_ERROR");
      expect(error.message).toContain("serve un piano Plus o Pro");
    }

    expect(openai.responses).toHaveLength(1);
    // The tokens are good: it is not a reason to renew them or to end the session.
    expect(openai.tokenForms.filter((form) => form.grant_type === "refresh_token")).toHaveLength(0);
    expect(parseCredentials(accounts.get(accountId)!.secret)).not.toBeNull();
  });

  it("starts again at once after a new sign-in", async () => {
    const accountId = await signIn();
    useLine([accountId, "gpt-plan"]);
    openai.mode = "limit";
    await runAi(task, request).catch(() => {});
    openai.mode = "ok";

    await signInWithChatGpt({ accountId, env });

    expect((await runAi(task, request)).text).toBe("Ciao, Fede");
  });

  it("revokes the session on disconnect, after which the router skips the account", async () => {
    const accountId = await signIn();

    expect(await signOutChatGpt(accountId, { env })).toEqual({ revoked: true });

    expect(openai.revokedTokens).toEqual(["refresh-2"]);
    expect(accounts.get(accountId)!.secret).toBeNull();
    const result = await runAi(task, request);
    expect(result.servedBy.accountId).toBe("backup");
    expect(result.attempts).toMatchObject([{ accountId, error: "NOT_CONFIGURED" }]);
    expect(openai.responses).toHaveLength(0);
  });

  it("signs in again with the saved client id after a disconnect", async () => {
    const accountId = await signIn();
    await signOutChatGpt(accountId, { env });

    const again = await signInWithChatGpt({ accountId, env });

    expect(again).toMatchObject({ accountId, created: false });
    const second = openai.authorizeRequests[1]!;
    expect(second.searchParams.get("client_id")).toBe("oaiapp_integration");
    expect(second.searchParams.has("agent_name_hint")).toBe(false);
    expect(second.searchParams.get("ext_agent_host_id")).toBe(
      openai.authorizeRequests[0]!.searchParams.get("ext_agent_host_id"),
    );
    expect((await runAi(task, request)).text).toBe("Ciao, Fede");
  });
});
