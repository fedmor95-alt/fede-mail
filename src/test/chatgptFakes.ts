import type { ChatGptEndpoints, ChatGptTransport, FormResponse } from "@/services/ai/chatgpt/config";
import { base64UrlEncode, type JsonWebKeyEntry } from "@/services/ai/chatgpt/idToken";

/** A signing key made for one test run, and JWTs signed with it. */
export interface TestSigner {
  kid: string;
  /** The public half, as it would appear in the issuer's key set. */
  publicJwk: JsonWebKeyEntry;
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
}

function encodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

export async function createTestSigner(kid = "test-key-1"): Promise<TestSigner> {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const publicJwk: JsonWebKeyEntry = { kty: "RSA", kid, alg: "RS256", use: "sig", n: exported.n, e: exported.e };

  return {
    kid,
    publicJwk,
    async sign(claims, header = {}) {
      const signed = `${encodeJson({ alg: "RS256", typ: "JWT", kid, ...header })}.${encodeJson(claims)}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        new TextEncoder().encode(signed) as unknown as BufferSource,
      );
      return `${signed}.${base64UrlEncode(new Uint8Array(signature))}`;
    },
  };
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value) as unknown as BufferSource);
  return base64UrlEncode(new Uint8Array(digest));
}

export const TEST_ENDPOINTS: ChatGptEndpoints = {
  issuer: "https://auth.test",
  authorizeUrl: "https://auth.test/api/accounts/authorize",
  tokenUrl: "https://auth.test/api/accounts/oauth/token",
  discoveryUrl: "https://auth.test/.well-known/openid-configuration",
  apiBaseUrl: "https://api.test/v1",
};

const JWKS_URL = "https://auth.test/.well-known/jwks.json";
const REVOKE_URL = "https://auth.test/api/accounts/oauth/revoke";

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
}

const oauthError = (status: number, error: string): FormResponse => ({ status, body: { error } });

/**
 * OpenAI's side of Sign in with ChatGPT, in memory: the browser step, the
 * token endpoint with rotating refresh tokens, the key set and the
 * revocation endpoint. It is also the transport the app code is given, so
 * everything it was asked is recorded here.
 */
export class FakeChatGpt implements ChatGptTransport {
  issuedClientId = "oaiapp_test_client";
  subject = "user-123";
  email: string | null = "fede@example.com";
  name: string | null = "Fede";
  /** What the token endpoint says was granted; null leaves `scope` out of its answers. */
  grantedScope: string | null = "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke";
  expiresIn = 3600;
  port = 1455;
  /** Milliseconds since the epoch; tests move it. */
  time = 1_800_000_000_000;

  /** Makes `listen` fail with this sentence. */
  listenError: string | null = null;
  /** Makes `openUrl` fail. */
  browserFails = false;
  /**
   * What the user does in the browser: the parameters the callback is hit
   * with, or null when the user never comes back. The default approves.
   */
  browser: (url: URL) => Record<string, string> | null = (url) => this.approve(url);
  /** Changes the claims of the ID token before it is signed. */
  idTokenClaims: (claims: Record<string, unknown>) => Record<string, unknown> = (claims) => claims;
  /** An answer to give instead of handling a token request (once it returns undefined, the request is handled). */
  tokenOverride: (fields: Record<string, string>) => FormResponse | Promise<FormResponse> | undefined = () => undefined;
  /** An answer of the revocation endpoint, or "unreachable". */
  revokeAnswer: FormResponse | "unreachable" = { status: 200, body: null };
  /** Whether the discovery document names a revocation endpoint. */
  discoveryIssuer = TEST_ENDPOINTS.issuer;
  /** The keys served at the JWKS address. */
  keys: JsonWebKeyEntry[];

  authorizeUrls: URL[] = [];
  listens: { ports: number[]; path: string }[] = [];
  waits: { port: number; state: string; timeoutSecs: number }[] = [];
  cancels: number[] = [];
  forms: { url: string; fields: Record<string, string> }[] = [];
  fetches: string[] = [];
  /** Refresh tokens that were revoked. */
  revoked: string[] = [];

  private codes = new Map<string, IssuedCode>();
  private refreshTokens = new Map<string, { clientId: string; current: boolean }>();
  private counter = 0;
  private pending: { resolve: (params: Record<string, string>) => void; reject: (reason: unknown) => void } | null = null;

  constructor(public signer: TestSigner) {
    this.keys = [signer.publicJwk];
  }

  now = (): number => this.time;

  /** The usual outcome of the browser step: OpenAI redirects back with a code. */
  approve(url: URL, extra: Record<string, string> = {}): Record<string, string> {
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
    return {
      code,
      state: url.searchParams.get("state") ?? "",
      ...(registering ? { client_id: clientId } : {}),
      ...extra,
    };
  }

  /** The tokens of the last successful exchange or refresh. */
  get currentRefreshToken(): string | null {
    for (const [token, entry] of this.refreshTokens) if (entry.current) return token;
    return null;
  }

  tokenRequests(grant: string): Record<string, string>[] {
    return this.forms.filter((f) => f.url === TEST_ENDPOINTS.tokenUrl && f.fields.grant_type === grant).map((f) => f.fields);
  }

  // --- ChatGptTransport ---

  async listen(ports: number[], path: string): Promise<number> {
    this.listens.push({ ports, path });
    if (this.listenError) throw this.listenError;
    return this.port;
  }

  waitForCallback(port: number, state: string, timeoutSecs: number): Promise<Record<string, string>> {
    this.waits.push({ port, state, timeoutSecs });
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
    });
  }

  async cancelCallback(port: number): Promise<void> {
    this.cancels.push(port);
    this.pending?.reject("Accesso annullato.");
    this.pending = null;
  }

  async openUrl(url: string): Promise<void> {
    if (this.browserFails) throw new Error("no browser");
    const parsed = new URL(url);
    this.authorizeUrls.push(parsed);
    const params = this.browser(parsed);
    if (params) {
      this.pending?.resolve(params);
      this.pending = null;
    }
  }

  async postForm(url: string, fields: Record<string, string>): Promise<FormResponse> {
    this.forms.push({ url, fields });
    if (url === TEST_ENDPOINTS.tokenUrl) {
      const override = await this.tokenOverride(fields);
      return override ?? this.token(fields);
    }
    if (url === REVOKE_URL) {
      if (this.revokeAnswer === "unreachable") throw "Non riesco a raggiungere il servizio.";
      if (this.revokeAnswer.status === 200 && fields.token) this.revoked.push(fields.token);
      return this.revokeAnswer;
    }
    return { status: 404, body: null };
  }

  fetch = async (input: string): Promise<Response> => {
    this.fetches.push(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (input === TEST_ENDPOINTS.discoveryUrl) {
      return json({ issuer: this.discoveryIssuer, jwks_uri: JWKS_URL, revocation_endpoint: REVOKE_URL });
    }
    if (input === JWKS_URL) return json({ keys: this.keys });
    return new Response("not found", { status: 404 });
  };

  // --- the token endpoint ---

  private async token(fields: Record<string, string>): Promise<FormResponse> {
    if (fields.resource !== "https://api.openai.com/v1") return oauthError(400, "invalid_target");

    if (fields.grant_type === "authorization_code") {
      const issued = this.codes.get(fields.code ?? "");
      if (!issued) return oauthError(400, "invalid_grant");
      this.codes.delete(fields.code ?? "");
      if (fields.client_id !== issued.clientId || fields.redirect_uri !== issued.redirectUri) {
        return oauthError(400, "invalid_grant");
      }
      if ((await sha256Base64Url(fields.code_verifier ?? "")) !== issued.challenge) return oauthError(400, "invalid_grant");
      return { status: 200, body: await this.tokens(issued.clientId, issued.nonce) };
    }

    if (fields.grant_type === "refresh_token") {
      const entry = this.refreshTokens.get(fields.refresh_token ?? "");
      if (!entry || entry.clientId !== fields.client_id) return oauthError(400, "invalid_grant");
      if (!entry.current) return { status: 400, body: { error: { code: "refresh_token_reused", message: "reused" } } };
      entry.current = false;
      return { status: 200, body: await this.tokens(entry.clientId, null) };
    }

    return oauthError(400, "unsupported_grant_type");
  }

  private async tokens(clientId: string, nonce: string | null): Promise<Record<string, unknown>> {
    const n = ++this.counter;
    const refreshToken = `refresh-${n}`;
    for (const entry of this.refreshTokens.values()) entry.current = false;
    this.refreshTokens.set(refreshToken, { clientId, current: true });

    const body: Record<string, unknown> = {
      access_token: `access-${n}`,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: this.expiresIn,
      earliest_refresh_at: Math.floor(this.time / 1000) + 300,
    };
    if (this.grantedScope !== null) body.scope = this.grantedScope;
    // Only a sign-in comes with an ID token; it repeats the nonce of the request.
    if (nonce !== null) {
      const seconds = Math.floor(this.time / 1000);
      body.id_token = await this.signer.sign(
        this.idTokenClaims({
          iss: TEST_ENDPOINTS.issuer,
          aud: clientId,
          sub: this.subject,
          iat: seconds,
          exp: seconds + 3600,
          nonce,
          ...(this.email ? { email: this.email, email_verified: true } : {}),
          ...(this.name ? { name: this.name } : {}),
        }),
      );
    }
    return body;
  }
}
