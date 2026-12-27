import { createAiAccount, getAiAccount, listAiAccounts, updateAiAccount } from "@/services/db/aiAccounts";
import { deleteSetting, getSetting, setSetting } from "@/services/db/settings";
import { AiError } from "../errors";
import type { AiAccount } from "../types";
import {
  AGENT_NAME,
  CALLBACK_HOST,
  CALLBACK_PATH,
  CALLBACK_PORTS,
  CHATGPT_PLAN_SCOPE,
  CHATGPT_RESOURCE,
  CHATGPT_SCOPES,
  DYNAMIC_CLIENT_ID,
  chatGptEnv,
  type ChatGptEndpoints,
  type ChatGptEnv,
  type FormResponse,
} from "./config";
import {
  parseCredentials,
  parseRetainedIdentity,
  readRegistration,
  serializeCredentials,
  serializeRetainedIdentity,
  withRegistration,
  type ChatGptCredentials,
  type ChatGptRegistration,
} from "./credentials";
import {
  IdTokenError,
  base64UrlEncode,
  decodeJwtPayload,
  verifyIdToken,
  type IdTokenClaims,
  type JsonWebKeyEntry,
} from "./idToken";
import { clearChatGptPlanPause } from "./pause";

// ---------------------------------------------------------------------------
// Errors of a sign-in
// ---------------------------------------------------------------------------

export type ChatGptSignInFailure =
  | "busy"
  | "cancelled"
  | "browser"
  | "callback"
  | "denied"
  | "state"
  | "registration"
  | "exchange"
  | "client"
  | "identity"
  | "other_account"
  | "no_plan"
  | "network";

/** `message` is the Italian sentence for the user; `detail` is for logs and never holds a token. */
export class ChatGptSignInError extends Error {
  reason: ChatGptSignInFailure;
  detail?: string;

  constructor(reason: ChatGptSignInFailure, message: string, detail?: string) {
    super(message);
    this.name = "ChatGptSignInError";
    this.reason = reason;
    this.detail = detail;
  }
}

const NETWORK_MESSAGE = "Non riesco a raggiungere ChatGPT. Controlla la connessione e riprova.";
const NOT_SIGNED_IN = "Questo account non ha un accesso a ChatGPT. Apri le impostazioni e premi «Continua con ChatGPT».";
const SESSION_EXPIRED = "L'accesso a ChatGPT è scaduto. Apri le impostazioni e accedi di nuovo.";
const SESSION_REFUSED = "ChatGPT non rinnova questo accesso. Apri le impostazioni e accedi di nuovo.";
const CLIENT_GONE = "ChatGPT non riconosce più questa app. Apri le impostazioni e accedi di nuovo.";
const RENEW_UNREACHABLE = "Non riesco a raggiungere ChatGPT per rinnovare l'accesso. Controlla la connessione.";
const RENEWAL_NOT_SAVED =
  "Non sono riuscito a salvare su questo computer il rinnovo dell'accesso a ChatGPT. Riprova tra poco.";
const PLAN_WITHDRAWN =
  "Questo accesso non ha più il permesso di usare il piano ChatGPT. Apri le impostazioni e accedi di nuovo.";

// ---------------------------------------------------------------------------
// Host id
// ---------------------------------------------------------------------------

const HOST_ID_SETTING = "chatgpt_host_id";
const HOST_ID_PATTERN = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let hostId: Promise<string> | null = null;

/**
 * The identifier of this installation (`ext_agent_host_id`): made once,
 * before the first sign-in, and sent with every one after it. It is opaque
 * and says nothing about the user; it is not a credential.
 */
export function getHostId(): Promise<string> {
  if (!hostId) {
    const loading = (async () => {
      const saved = await getSetting(HOST_ID_SETTING);
      if (saved && HOST_ID_PATTERN.test(saved)) return saved;
      const created = `urn:uuid:${crypto.randomUUID()}`;
      await setSetting(HOST_ID_SETTING, created);
      return created;
    })();
    hostId = loading;
    loading.catch(() => {
      if (hostId === loading) hostId = null;
    });
  }
  return hostId;
}

// ---------------------------------------------------------------------------
// PKCE and the authorization request
// ---------------------------------------------------------------------------

/** A fresh random value in base64url (43 characters for 32 bytes). */
export function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return base64UrlEncode(buffer);
}

/** The S256 challenge of a PKCE verifier: base64url of its SHA-256, without padding. */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier) as unknown as BufferSource);
  return base64UrlEncode(new Uint8Array(digest));
}

export function callbackUri(port: number): string {
  return `http://${CALLBACK_HOST}:${port}${CALLBACK_PATH}`;
}

export interface AuthorizeRequest {
  /** The client id issued at registration, or null for a first registration. */
  clientId: string | null;
  hostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  /** The ID token kept from this account's last sign-in (only with an issued client id). */
  idTokenHint?: string | null;
  /** The email of this account's validated ID token (only with an issued client id). */
  loginHint?: string | null;
  /** Ask for consent again: the last sign-in came back without the plan permission. */
  forceConsent?: boolean;
}

/** The address to open in the system browser, with every value percent-encoded. */
export function buildAuthorizeUrl(endpoints: Pick<ChatGptEndpoints, "authorizeUrl">, request: AuthorizeRequest): string {
  const params: [string, string][] = [];
  if (request.clientId) {
    params.push(["client_id", request.clientId]);
  } else {
    params.push(["client_id", DYNAMIC_CLIENT_ID], ["agent_name_hint", AGENT_NAME]);
  }
  params.push(["ext_agent_host_id", request.hostId]);
  if (request.clientId && request.idTokenHint) params.push(["id_token_hint", request.idTokenHint]);
  if (request.clientId && request.loginHint) params.push(["login_hint", request.loginHint]);
  params.push(
    ["response_type", "code"],
    ["redirect_uri", request.redirectUri],
    ["scope", CHATGPT_SCOPES.join(" ")],
    ["resource", CHATGPT_RESOURCE],
    ["state", request.state],
    ["nonce", request.nonce],
    ["code_challenge_method", "S256"],
    ["code_challenge", request.codeChallenge],
  );
  if (request.clientId && request.forceConsent) params.push(["prompt", "consent"]);
  const query = params.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
  return `${endpoints.authorizeUrl}?${query}`;
}

// ---------------------------------------------------------------------------
// The callback
// ---------------------------------------------------------------------------

export interface PendingAuthorization {
  state: string;
  /** The issued client id the request was made with, or null when it asked for a registration. */
  clientId: string | null;
}

export interface CallbackResult {
  code: string;
  /** The client id to exchange the code with: the one just issued, or the one already saved. */
  clientId: string;
  /** True when this callback issued the client id. */
  registered: boolean;
  /** The scopes the callback names, when it does (the token response is what counts). */
  scope: string | null;
}

/**
 * Reads the parameters of the loopback callback for the attempt in
 * `pending`. Throws a ChatGptSignInError when the callback is not from this
 * attempt, carries an error, or lacks what the exchange needs.
 */
export function readCallback(params: Record<string, string>, pending: PendingAuthorization): CallbackResult {
  if (!pending.state || params.state !== pending.state) {
    throw new ChatGptSignInError("state", "La risposta non viene dall'accesso che hai avviato. Riprova.");
  }
  if (params.error) {
    if (params.error === "access_denied") {
      throw new ChatGptSignInError("denied", "Hai scelto di non dare l'accesso: nessun account è stato collegato.");
    }
    throw new ChatGptSignInError("callback", "ChatGPT non ha completato l'accesso. Riprova.", params.error);
  }
  const code = params.code;
  if (!code) throw new ChatGptSignInError("callback", "ChatGPT non ha completato l'accesso. Riprova.", "no code");

  const returned = params.client_id || null;
  if (pending.clientId === null) {
    // A registration that names no issued client is not finished.
    if (!returned || returned === DYNAMIC_CLIENT_ID) {
      throw new ChatGptSignInError("registration", "ChatGPT non ha completato la registrazione di questa app. Riprova.");
    }
    return { code, clientId: returned, registered: true, scope: params.scope || null };
  }
  // A returning sign-in may leave the client id out, but may not answer for another one.
  if (returned && returned !== pending.clientId) {
    throw new ChatGptSignInError("registration", "ChatGPT ha risposto per un'altra registrazione. Riprova.");
  }
  return { code, clientId: pending.clientId, registered: false, scope: params.scope || null };
}

// ---------------------------------------------------------------------------
// The token endpoint
// ---------------------------------------------------------------------------

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  tokenType: string;
  /** Seconds the access token lasts. */
  expiresIn: number;
  /** The granted scopes as the endpoint names them, or null when it does not. */
  scope: string | null;
  /** The moment before which a refresh is not expected (milliseconds since the epoch), or null when the endpoint names none. */
  earliestRefreshAt: number | null;
}

const DEFAULT_EXPIRES_IN = 3600;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** A point in time given as seconds or milliseconds since the epoch, or as a date string; null for anything else. */
function epochMs(value: unknown): number | null {
  let time: number;
  if (typeof value === "number") time = value;
  else if (typeof value === "string" && value.trim() !== "") {
    time = Number.isFinite(Number(value)) ? Number(value) : Date.parse(value);
  } else return null;
  if (!Number.isFinite(time) || time <= 0) return null;
  // Seconds stay below this for another three thousand years; milliseconds passed it in 1973.
  return time < 1e11 ? Math.round(time * 1000) : Math.round(time);
}

/** The tokens in a token-endpoint answer; only the access token is required. */
export function readTokenResponse(body: unknown): TokenSet | null {
  const value = record(body);
  const accessToken = nonEmpty(value?.access_token);
  if (!value || !accessToken) return null;
  const expiresIn = Number(value.expires_in);
  return {
    accessToken,
    refreshToken: nonEmpty(value.refresh_token),
    idToken: nonEmpty(value.id_token),
    tokenType: nonEmpty(value.token_type) ?? "Bearer",
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN,
    scope: nonEmpty(value.scope),
    earliestRefreshAt: epochMs(value.earliest_refresh_at),
  };
}

/** The machine-readable code of an error answer: OAuth's `error`, or OpenAI's `error.code`. */
export function oauthErrorCode(body: unknown): string | null {
  const value = record(body);
  if (!value) return null;
  const nested = record(value.error);
  return nonEmpty(value.error) ?? nonEmpty(nested?.code) ?? nonEmpty(nested?.type) ?? nonEmpty(value.code);
}

function splitScopes(scope: string | null | undefined): string[] {
  return (scope ?? "").split(/\s+/).filter(Boolean);
}

/** The scopes the access token itself names, when it is a JWT that carries them (`scope`, or `scp`). */
function accessTokenScope(accessToken: string): string | null {
  const claims = decodeJwtPayload(accessToken);
  if (Array.isArray(claims?.scp)) {
    return claims.scp.filter((scope): scope is string => typeof scope === "string").join(" ") || null;
  }
  return nonEmpty(claims?.scope) ?? nonEmpty(claims?.scp);
}

async function postForm(env: ChatGptEnv, url: string, fields: Record<string, string>): Promise<FormResponse> {
  const answer = await env.transport.postForm(url, fields);
  const status = Number(record(answer)?.status);
  if (!Number.isInteger(status)) throw new Error("no status in the answer");
  return { status, body: record(answer)?.body ?? null };
}

async function exchangeCode(
  env: ChatGptEnv,
  input: { clientId: string; code: string; codeVerifier: string; redirectUri: string },
): Promise<TokenSet> {
  let response: FormResponse;
  try {
    response = await postForm(env, env.endpoints.tokenUrl, {
      grant_type: "authorization_code",
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
      resource: CHATGPT_RESOURCE,
    });
  } catch {
    throw new ChatGptSignInError("network", NETWORK_MESSAGE);
  }
  const tokens = response.status === 200 ? readTokenResponse(response.body) : null;
  if (tokens) return tokens;

  const code = oauthErrorCode(response.body);
  if (code === "invalid_grant") {
    throw new ChatGptSignInError("exchange", "Il codice di accesso è scaduto o è già stato usato. Riprova.", code);
  }
  if (code === "invalid_client") {
    throw new ChatGptSignInError("client", "ChatGPT non riconosce più questa app. Riprova: verrà registrata di nuovo.", code);
  }
  if (response.status >= 500) throw new ChatGptSignInError("network", NETWORK_MESSAGE, `HTTP ${response.status}`);
  throw new ChatGptSignInError(
    "exchange",
    "ChatGPT non ha completato l'accesso. Riprova tra poco.",
    code ?? `HTTP ${response.status}`,
  );
}

// ---------------------------------------------------------------------------
// The issuer's discovery document and signing keys
// ---------------------------------------------------------------------------

interface Discovery {
  jwksUri: string;
  revocationEndpoint: string | null;
}

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const discoveries = new Map<string, { at: number; value: Discovery }>();
const keySets = new Map<string, { at: number; keys: JsonWebKeyEntry[] }>();

/** HTTPS, or plain HTTP on this computer (tests). */
function isEndpointUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  } catch {
    return false;
  }
}

/** How long the issuer's small public documents may take to arrive. */
const DOCUMENT_TIMEOUT_MS = 15_000;

async function getJson(env: ChatGptEnv, url: string): Promise<Record<string, unknown>> {
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), DOCUMENT_TIMEOUT_MS);
  try {
    const response = await env.transport.fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: giveUp.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = record(await response.json());
    if (!body) throw new Error("not a JSON object");
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function loadDiscovery(env: ChatGptEnv): Promise<Discovery> {
  const url = env.endpoints.discoveryUrl;
  const cached = discoveries.get(url);
  if (cached && env.now() - cached.at < DISCOVERY_TTL_MS) return cached.value;

  const document = await getJson(env, url);
  // A document that speaks for another issuer must not choose the keys tokens are checked with.
  if (document.issuer !== env.endpoints.issuer) throw new Error("issuer mismatch in the discovery document");
  if (!isEndpointUrl(document.jwks_uri)) throw new Error("no usable jwks_uri");
  const value: Discovery = {
    jwksUri: document.jwks_uri,
    revocationEndpoint: isEndpointUrl(document.revocation_endpoint) ? document.revocation_endpoint : null,
  };
  discoveries.set(url, { at: env.now(), value });
  return value;
}

async function loadSigningKeys(env: ChatGptEnv, refresh: boolean): Promise<JsonWebKeyEntry[]> {
  const { jwksUri } = await loadDiscovery(env);
  const cached = keySets.get(jwksUri);
  if (!refresh && cached && env.now() - cached.at < DISCOVERY_TTL_MS) return cached.keys;

  const document = await getJson(env, jwksUri);
  const keys = Array.isArray(document.keys)
    ? document.keys.filter((key): key is JsonWebKeyEntry => !!record(key))
    : [];
  keySets.set(jwksUri, { at: env.now(), keys });
  return keys;
}

async function verifyIdentity(env: ChatGptEnv, idToken: string, clientId: string, nonce: string): Promise<IdTokenClaims> {
  let keysFailed = false;
  try {
    return await verifyIdToken(idToken, {
      issuer: env.endpoints.issuer,
      audience: clientId,
      nonce,
      now: env.now(),
      loadKeys: async (refresh) => {
        try {
          return await loadSigningKeys(env, refresh);
        } catch (err) {
          keysFailed = true;
          throw err;
        }
      },
    });
  } catch (err) {
    if (keysFailed) throw new ChatGptSignInError("network", NETWORK_MESSAGE);
    const problem = err instanceof IdTokenError ? err.problem : "malformed";
    const clock = problem === "expired" || problem === "not_yet_valid";
    throw new ChatGptSignInError(
      "identity",
      clock
        ? "Non sono riuscito a verificare l'accesso. Controlla che data e ora del computer siano giuste e riprova."
        : "Non sono riuscito a verificare chi ha fatto l'accesso. Riprova.",
      problem,
    );
  }
}

// ---------------------------------------------------------------------------
// A registration waiting for its sign-in to be completed
// ---------------------------------------------------------------------------

const PENDING_REGISTRATION_SETTING = "chatgpt_pending_registration";
/** Long enough to try again at once, short enough not to be used for another person's sign-in later. */
const PENDING_REGISTRATION_TTL_MS = 60 * 60 * 1000;

interface PendingRegistration {
  clientId: string;
  savedAt: number;
  needsConsent: boolean;
}

/**
 * The client id of a registration whose sign-in did not reach the end (the
 * one-time code failed, or the plan permission was not given). The next
 * attempt reuses it instead of registering the app once more.
 */
async function readPendingRegistration(env: ChatGptEnv): Promise<PendingRegistration | null> {
  const raw = await getSetting(PENDING_REGISTRATION_SETTING);
  if (!raw) return null;
  try {
    const value = record(JSON.parse(raw));
    const clientId = nonEmpty(value?.clientId);
    const savedAt = Number(value?.savedAt);
    if (!clientId || clientId === DYNAMIC_CLIENT_ID || !Number.isFinite(savedAt)) return null;
    if (env.now() - savedAt > PENDING_REGISTRATION_TTL_MS || savedAt > env.now()) return null;
    return { clientId, savedAt, needsConsent: value?.needsConsent === true };
  } catch {
    return null;
  }
}

async function savePendingRegistration(env: ChatGptEnv, clientId: string, needsConsent: boolean): Promise<void> {
  const pending: PendingRegistration = { clientId, savedAt: env.now(), needsConsent };
  await setSetting(PENDING_REGISTRATION_SETTING, JSON.stringify(pending));
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

/** How long the browser part may take before the attempt is given up. */
const SIGN_IN_TIMEOUT_SECONDS = 600;

export interface SignInOptions {
  /** Sign in again for this account, with the client id it was registered with. */
  accountId?: string;
  /** Aborting it cancels the attempt and closes the callback listener. */
  signal?: AbortSignal;
  /** Called once the browser was opened and the app is waiting for the user. */
  onBrowserOpened?: () => void;
  env?: Partial<ChatGptEnv>;
}

export interface SignInResult {
  accountId: string;
  kind: "chatgpt";
  /** True when the sign-in made a new account, false when it reconnected an existing one. */
  created: boolean;
  email: string | null;
}

let signInRunning = false;

function cancelled(): ChatGptSignInError {
  return new ChatGptSignInError("cancelled", "Accesso annullato.");
}

function accountLabel(email: string | null): string {
  return email ? `ChatGPT (${email})` : "ChatGPT";
}

/**
 * Runs the whole browser sign-in: loopback listener, system browser, code
 * exchange, ID-token validation, check of the plan permission, and the
 * account saved with its tokens in its encrypted secret. Throws a
 * ChatGptSignInError with an Italian sentence when it does not reach the end;
 * nothing is saved as a usable account in that case.
 */
export async function signInWithChatGpt(options: SignInOptions = {}): Promise<SignInResult> {
  if (signInRunning) throw new ChatGptSignInError("busy", "Un accesso a ChatGPT è già in corso.");
  signInRunning = true;
  try {
    return await runSignIn(chatGptEnv(options.env), options);
  } finally {
    signInRunning = false;
  }
}

async function runSignIn(env: ChatGptEnv, options: SignInOptions): Promise<SignInResult> {
  const { signal } = options;
  if (signal?.aborted) throw cancelled();

  let existing: AiAccount | null = null;
  if (options.accountId) {
    existing = await getAiAccount(options.accountId);
    if (!existing || existing.kind !== "chatgpt") {
      throw new ChatGptSignInError("callback", "Questo account non esiste più.");
    }
  }
  const registration = existing ? readRegistration(existing.meta) : null;
  // The ID token of this account's last sign-in, kept also when its session
  // ended by itself (it may have expired: it names the account, nothing more).
  const kept = existing ? parseRetainedIdentity(existing.secret) : null;
  const retained =
    registration && kept?.clientId === registration.clientId && kept.subject === registration.subject ? kept : null;
  // A registration left half way is picked up only by a sign-in for a new account.
  const pendingRegistration = existing ? null : await readPendingRegistration(env);

  const clientId = registration?.clientId ?? pendingRegistration?.clientId ?? null;
  const host = await getHostId();
  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken();
  const codeChallenge = await pkceChallenge(codeVerifier);

  let port: number;
  try {
    port = await env.transport.listen(CALLBACK_PORTS, CALLBACK_PATH);
  } catch (err) {
    throw new ChatGptSignInError(
      "browser",
      typeof err === "string" && err ? err : "Non sono riuscito a preparare l'accesso. Riprova.",
    );
  }
  const redirectUri = callbackUri(port);

  let waiting = true;
  const closeListener = () => {
    if (!waiting) return;
    waiting = false;
    void env.transport.cancelCallback(port).catch(() => {});
  };
  signal?.addEventListener("abort", closeListener, { once: true });

  let params: Record<string, string>;
  try {
    if (signal?.aborted) throw cancelled();
    const url = buildAuthorizeUrl(env.endpoints, {
      clientId,
      hostId: host,
      redirectUri,
      state,
      nonce,
      codeChallenge,
      idTokenHint: retained?.idToken,
      loginHint: registration?.email,
      forceConsent: registration?.needsConsent || pendingRegistration?.needsConsent,
    });
    // Asked for before the browser opens, so the listener is already serving when the redirect comes.
    const arrival = env.transport.waitForCallback(port, state, SIGN_IN_TIMEOUT_SECONDS);
    arrival.catch(() => {});
    try {
      await env.transport.openUrl(url);
    } catch {
      throw new ChatGptSignInError("browser", "Non sono riuscito ad aprire il browser per l'accesso.");
    }
    options.onBrowserOpened?.();
    try {
      params = await arrival;
    } catch (err) {
      // The browser never came back. If that is because OpenAI no longer knows
      // the client id of a registration left half way, asking with it again
      // would end the same way: the next attempt registers afresh.
      if (pendingRegistration) await deleteSetting(PENDING_REGISTRATION_SETTING).catch(() => {});
      if (signal?.aborted) throw cancelled();
      // The listener's own reasons (time ran out, port lost) are already Italian sentences.
      throw new ChatGptSignInError(
        "callback",
        typeof err === "string" && err ? err : "L'accesso non è stato completato. Riprova.",
      );
    }
    waiting = false;
  } finally {
    closeListener();
    signal?.removeEventListener("abort", closeListener);
  }

  let callback: CallbackResult;
  try {
    callback = readCallback(params, { state, clientId });
  } catch (err) {
    // A saved client id the server no longer takes must not be proposed again.
    if (pendingRegistration && err instanceof ChatGptSignInError && err.reason !== "denied" && err.reason !== "state") {
      await deleteSetting(PENDING_REGISTRATION_SETTING).catch(() => {});
    }
    throw err;
  }

  // The one-time code can still fail: the issued client id is kept first, so
  // that trying again does not register the app a second time.
  if (callback.registered) await savePendingRegistration(env, callback.clientId, false);

  let tokens: TokenSet;
  try {
    tokens = await exchangeCode(env, { clientId: callback.clientId, code: callback.code, codeVerifier, redirectUri });
  } catch (err) {
    // A client id the token endpoint does not know is of no use to a later attempt.
    if (err instanceof ChatGptSignInError && err.reason === "client") {
      await deleteSetting(PENDING_REGISTRATION_SETTING).catch(() => {});
      if (existing) await forgetCredentials(existing.id, "nothing").catch(() => {});
    }
    throw err;
  }
  const abandon = async (error: ChatGptSignInError): Promise<never> => {
    // Tokens that will not be kept should not stay valid at OpenAI.
    await revokeRefreshToken(env, callback.clientId, tokens.refreshToken, 1).catch(() => false);
    throw error;
  };

  if (!tokens.idToken) {
    return abandon(new ChatGptSignInError("identity", "ChatGPT non ha detto chi ha fatto l'accesso. Riprova.", "no id_token"));
  }
  let identity: IdTokenClaims;
  try {
    identity = await verifyIdentity(env, tokens.idToken, callback.clientId, nonce);
  } catch (err) {
    return abandon(err as ChatGptSignInError);
  }
  if (registration && identity.sub !== registration.subject) {
    return abandon(
      new ChatGptSignInError(
        "other_account",
        "Hai fatto l'accesso con un account ChatGPT diverso da quello collegato qui. Riprova con quello giusto, oppure aggiungi un altro account.",
      ),
    );
  }

  // What was granted is what the token answer says; when it does not say, the
  // access token's own claim, then the callback. An answer that names no scope
  // anywhere grants what was asked for (RFC 6749, section 5.1).
  const scopes = splitScopes(
    tokens.scope ?? accessTokenScope(tokens.accessToken) ?? callback.scope ?? CHATGPT_SCOPES.join(" "),
  );
  if (!scopes.includes(CHATGPT_PLAN_SCOPE)) {
    if (existing && registration) {
      await updateAiAccount(existing.id, {
        meta: withRegistration(existing.meta, { ...registration, needsConsent: true }),
      });
    } else {
      await savePendingRegistration(env, callback.clientId, true);
    }
    return abandon(
      new ChatGptSignInError(
        "no_plan",
        "L'accesso è riuscito, ma senza il permesso di usare il piano ChatGPT. Riprova e accetta di usare il piano.",
      ),
    );
  }
  if (signal?.aborted) return abandon(cancelled());

  const now = env.now();
  const credentials: ChatGptCredentials = {
    version: 1,
    clientId: callback.clientId,
    subject: identity.sub,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    idToken: tokens.idToken,
    tokenType: tokens.tokenType,
    scopes,
    expiresAt: now + tokens.expiresIn * 1000,
    savedAt: now,
    ...(tokens.earliestRefreshAt !== null ? { earliestRefreshAt: tokens.earliestRefreshAt } : {}),
  };
  const saved: ChatGptRegistration = {
    clientId: callback.clientId,
    subject: identity.sub,
    issuer: env.endpoints.issuer,
    email: identity.email,
    name: identity.name,
    ...(registration?.welcomed ? { welcomed: true } : {}),
  };

  // The same registration is never kept twice: a sign-in that ends on a
  // client id already saved here renews that account.
  const target =
    existing ??
    (await listAiAccounts()).find(
      (account) => account.kind === "chatgpt" && readRegistration(account.meta)?.clientId === callback.clientId,
    ) ??
    null;

  let accountId: string;
  if (target) {
    const kept = readRegistration(target.meta);
    await updateAiAccount(target.id, {
      // The name follows who is signed in (nothing else names a ChatGPT account).
      label: accountLabel(identity.email),
      secret: serializeCredentials(credentials),
      meta: withRegistration(target.meta, { ...saved, ...(kept?.welcomed ? { welcomed: true } : {}) }),
    });
    accountId = target.id;
  } else {
    const created = await createAiAccount({
      kind: "chatgpt",
      label: accountLabel(identity.email),
      secret: serializeCredentials(credentials),
      meta: withRegistration({}, saved),
    });
    accountId = created.id;
  }
  await deleteSetting(PENDING_REGISTRATION_SETTING).catch(() => {});
  // A new sign-in starts clean: nothing left over from the session before it.
  unsavedRenewals.delete(accountId);
  clearChatGptPlanPause(accountId);

  return { accountId, kind: "chatgpt", created: !target, email: identity.email };
}

// ---------------------------------------------------------------------------
// Renewing the access token
// ---------------------------------------------------------------------------

/** The access token is renewed this long before it stops working. */
const RENEW_BEFORE_EXPIRY_MS = 2 * 60 * 1000;

/** Answers after which the refresh token will never work again. */
const DEAD_REFRESH_TOKEN = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

/** One renewal at a time per account in this window; callers that arrive meanwhile share it. */
const renewals = new Map<string, Promise<ChatGptCredentials>>();

/**
 * A renewed token set that could not be written to the account yet, with
 * the refresh token it replaced. That one is spent: until the new set is
 * saved, this is the only copy of the session, so it is kept for the life of
 * the window and written at the next chance.
 */
const unsavedRenewals = new Map<string, { replaced: string | null; next: ChatGptCredentials }>();

/** The pauses before a failed save of renewed tokens is tried again. */
const SAVE_RETRY_MS = [150, 600];
/**
 * Where windows do not share the lock: how long to look for the tokens another
 * window may be saving, after an answer that says the refresh token was used.
 */
const REREAD_AFTER_MS = [150, 450];

function webLocks(): LockManager | null {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  return locks && typeof locks.request === "function" ? locks : null;
}

/**
 * Runs `work` alone among everything that renews or ends the session of the
 * account, in every window of the app where the webview has Web Locks (the
 * windows share them); elsewhere it just runs.
 */
async function withAccountLock<T>(accountId: string, work: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  if (!locks) return work();
  return (await locks.request(`velo-chatgpt-session-${accountId}`, () => work())) as T;
}

async function storedCredentials(accountId: string): Promise<ChatGptCredentials | null> {
  const account = await getAiAccount(accountId);
  return account?.kind === "chatgpt" ? parseCredentials(account.secret) : null;
}

function isUsable(credentials: ChatGptCredentials, now: number, rejected: string | undefined): boolean {
  if (credentials.accessToken === rejected || credentials.expiresAt <= now) return false;
  if (credentials.expiresAt - now > RENEW_BEFORE_EXPIRY_MS) return true;
  // Near its end, but the token endpoint said a refresh is not due yet: the token still works.
  return typeof credentials.earliestRefreshAt === "number" && now < credentials.earliestRefreshAt;
}

/**
 * Removes the tokens of an account. `keep` says what stays:
 * - "hint": the registration and, in the secret, who the account is with its
 *   last ID token, for the next sign-in (a session that ended by itself);
 * - "registration": the registration only (the user disconnected);
 * - "nothing": not even that (OpenAI no longer knows the client).
 */
async function forgetCredentials(
  accountId: string,
  keep: "hint" | "registration" | "nothing",
  change: Pick<ChatGptRegistration, "needsConsent"> = {},
): Promise<void> {
  unsavedRenewals.delete(accountId);
  clearChatGptPlanPause(accountId);

  const account = await getAiAccount(accountId);
  if (!account) return;
  if (keep === "nothing") {
    const meta = { ...account.meta };
    delete meta.chatgpt;
    await updateAiAccount(accountId, { secret: null, meta });
    return;
  }

  const registration = readRegistration(account.meta);
  const identity = keep === "hint" ? parseRetainedIdentity(account.secret) : null;
  const hint =
    registration && identity?.clientId === registration.clientId && identity.subject === registration.subject
      ? identity
      : null;
  const secret = hint ? serializeRetainedIdentity(hint) : null;
  if (!registration) {
    await updateAiAccount(accountId, { secret: null });
    return;
  }

  const { signedOut: wasSignedOut, ...rest } = registration;
  const next: ChatGptRegistration = { ...rest, ...change, ...(hint ? { signedOut: true } : {}) };
  // The registration is written only when it says something new.
  const sameMeta = !!wasSignedOut === !!next.signedOut && !!registration.needsConsent === !!next.needsConsent;
  await updateAiAccount(accountId, sameMeta ? { secret } : { secret, meta: withRegistration(account.meta, next) });
}

/** Writes renewed tokens to the account, trying again when the write fails. False when it never went through. */
async function saveRenewal(env: ChatGptEnv, accountId: string, next: ChatGptCredentials): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      // Without the "configuration changed" notice: nothing the user set up is different.
      await updateAiAccount(accountId, { secret: serializeCredentials(next) }, { quiet: true });
      return true;
    } catch {
      const wait = SAVE_RETRY_MS[attempt];
      if (wait === undefined) return false;
      await env.wait(wait);
    }
  }
}

async function renew(accountId: string, env: ChatGptEnv, rejected: string | undefined): Promise<ChatGptCredentials> {
  // Another caller, or another window, may have renewed while this one waited its turn.
  let stored = await storedCredentials(accountId);
  if (!stored) {
    unsavedRenewals.delete(accountId);
    throw new AiError("AUTH_ERROR", NOT_SIGNED_IN);
  }

  // Tokens this window already renewed but could not write: they replace
  // what is saved as long as that is still the set they were made from.
  const unsaved = unsavedRenewals.get(accountId);
  if (unsaved) {
    const stillCurrent =
      unsaved.replaced === stored.refreshToken &&
      unsaved.next.clientId === stored.clientId &&
      unsaved.next.subject === stored.subject;
    if (!stillCurrent) {
      unsavedRenewals.delete(accountId);
    } else {
      if (!(await saveRenewal(env, accountId, unsaved.next))) {
        throw new AiError("NETWORK_ERROR", RENEWAL_NOT_SAVED, "renewed tokens not saved");
      }
      unsavedRenewals.delete(accountId);
      stored = unsaved.next;
    }
  }

  if (isUsable(stored, env.now(), rejected)) return stored;
  if (!stored.refreshToken) {
    await forgetCredentials(accountId, "hint");
    throw new AiError("AUTH_ERROR", SESSION_EXPIRED, "no refresh token");
  }

  let response: FormResponse;
  try {
    // `scope` is left out on purpose: that keeps the grant as it is.
    response = await postForm(env, env.endpoints.tokenUrl, {
      grant_type: "refresh_token",
      client_id: stored.clientId,
      refresh_token: stored.refreshToken,
      resource: CHATGPT_RESOURCE,
    });
  } catch {
    throw new AiError("NETWORK_ERROR", RENEW_UNREACHABLE);
  }

  const tokens = response.status === 200 ? readTokenResponse(response.body) : null;
  if (tokens) {
    const now = env.now();
    const { earliestRefreshAt: _before, ...kept } = stored;
    const next: ChatGptCredentials = {
      ...kept,
      accessToken: tokens.accessToken,
      // The refresh token rotates: the old one is spent as soon as this answer exists.
      refreshToken: tokens.refreshToken ?? stored.refreshToken,
      tokenType: tokens.tokenType,
      scopes: tokens.scope ? splitScopes(tokens.scope) : stored.scopes,
      expiresAt: now + tokens.expiresIn * 1000,
      savedAt: now,
      ...(tokens.earliestRefreshAt !== null ? { earliestRefreshAt: tokens.earliestRefreshAt } : {}),
    };

    // An answer that names the granted scopes and leaves the plan out: the
    // permission was taken back. These tokens are of no use to this app.
    if (tokens.scope && !next.scopes.includes(CHATGPT_PLAN_SCOPE)) {
      await revokeRefreshToken(env, stored.clientId, next.refreshToken, 1).catch(() => false);
      await forgetCredentials(accountId, "hint", { needsConsent: true });
      throw new AiError("AUTH_ERROR", PLAN_WITHDRAWN, "refresh without the plan scope");
    }

    // Written before anyone uses it. If the write does not go through, the
    // set stays in memory: the refresh token it came from cannot be used again.
    if (!(await saveRenewal(env, accountId, next))) {
      unsavedRenewals.set(accountId, { replaced: stored.refreshToken, next });
      throw new AiError("NETWORK_ERROR", RENEWAL_NOT_SAVED, "renewed tokens not saved");
    }
    return next;
  }

  const code = oauthErrorCode(response.body);
  if (code && DEAD_REFRESH_TOKEN.has(code)) {
    // Where windows do not share the lock, another one may have used this
    // refresh token first: its replacement is then saved already, or about to be.
    for (const wait of [0, ...(webLocks() ? [] : REREAD_AFTER_MS)]) {
      if (wait) await env.wait(wait);
      const latest = await storedCredentials(accountId);
      if (latest && latest.refreshToken !== stored.refreshToken && isUsable(latest, env.now(), rejected)) return latest;
    }
    await forgetCredentials(accountId, "hint");
    throw new AiError("AUTH_ERROR", SESSION_EXPIRED, code);
  }
  if (code === "invalid_client") {
    await forgetCredentials(accountId, "nothing");
    throw new AiError("AUTH_ERROR", CLIENT_GONE, code);
  }
  // A failure of the service is not a reason to lose the sign-in.
  if (response.status >= 500 || response.status === 429) {
    throw new AiError("NETWORK_ERROR", RENEW_UNREACHABLE, `HTTP ${response.status}`);
  }
  throw new AiError("AUTH_ERROR", SESSION_REFUSED, code ?? `HTTP ${response.status}`);
}

function sharedRenewal(accountId: string, env: ChatGptEnv, rejected: string | undefined): Promise<ChatGptCredentials> {
  const running = renewals.get(accountId);
  if (running) return running;
  const renewal = withAccountLock(accountId, () => renew(accountId, env, rejected)).finally(() => {
    if (renewals.get(accountId) === renewal) renewals.delete(accountId);
  });
  renewals.set(accountId, renewal);
  return renewal;
}

export interface AccessTokenOptions {
  /** An access token the API has just refused: a different one is wanted. */
  rejected?: string;
  env?: Partial<ChatGptEnv>;
}

/**
 * The access token to call the API with for a `chatgpt` account, renewed
 * first when it is about to expire. Always read from the saved account, so
 * a renewal made elsewhere is picked up. Throws an AiError: AUTH_ERROR when
 * the user has to sign in again, NETWORK_ERROR when the renewal could not
 * be reached, or its tokens could not be saved (the sign-in is kept).
 */
export async function getChatGptAccessToken(accountId: string, options: AccessTokenOptions = {}): Promise<string> {
  const env = chatGptEnv(options.env);
  const stored = await storedCredentials(accountId);
  if (!stored) throw new AiError("AUTH_ERROR", NOT_SIGNED_IN);
  if (isUsable(stored, env.now(), options.rejected)) return stored.accessToken;

  let renewed = await sharedRenewal(accountId, env, options.rejected);
  // The renewal that was already running did not know this token had been refused.
  if (renewed.accessToken === options.rejected) renewed = await sharedRenewal(accountId, env, options.rejected);
  return renewed.accessToken;
}

// ---------------------------------------------------------------------------
// Sign-out
// ---------------------------------------------------------------------------

const REVOKE_BACKOFF_MS = [400, 1200];

/**
 * Ends the renewable session at OpenAI. True when the endpoint confirmed it
 * (it answers 200 also for a token that was already invalid), or when there
 * was nothing to end.
 */
async function revokeRefreshToken(
  env: ChatGptEnv,
  clientId: string,
  refreshToken: string | null,
  attempts: number,
): Promise<boolean> {
  if (!refreshToken) return true;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await env.wait(REVOKE_BACKOFF_MS[attempt - 1] ?? 1200);
    try {
      const { revocationEndpoint } = await loadDiscovery(env);
      if (!revocationEndpoint) return false;
      const response = await postForm(env, revocationEndpoint, {
        token: refreshToken,
        token_type_hint: "refresh_token",
        client_id: clientId,
      });
      if (response.status === 200) return true;
      // Only a failure of the service is worth another try.
      if (response.status < 500) return false;
    } catch {
      // unreachable: try again while there are attempts left
    }
  }
  return false;
}

export interface SignOutOptions {
  /** How many times the revocation is tried when the service cannot be reached (default 3). */
  attempts?: number;
  /** How long the revocation may take in all before the tokens are removed anyway (default 12 s). */
  timeoutMs?: number;
  env?: Partial<ChatGptEnv>;
}

const REVOKE_TIMEOUT_MS = 12_000;

export interface SignOutResult {
  /** False when OpenAI did not confirm the end of the session: the user can remove the app in ChatGPT's settings. */
  revoked: boolean;
}

/**
 * Disconnects a `chatgpt` account: the session is revoked at OpenAI, then the
 * tokens are removed from this computer whatever the answer was. The
 * registration (issued client id, who signed in) stays for a later sign-in.
 */
export async function signOutChatGpt(accountId: string, options: SignOutOptions = {}): Promise<SignOutResult> {
  const env = chatGptEnv(options.env);
  return withAccountLock(accountId, async () => {
    const stored = await storedCredentials(accountId);
    if (!stored) {
      // Nothing to revoke. A secret that holds no usable tokens goes all the
      // same: what a session that ended by itself left behind, for one.
      const account = await getAiAccount(accountId);
      if (account?.kind === "chatgpt" && account.secret) await forgetCredentials(accountId, "registration");
      return { revoked: true };
    }
    // The user asked to be disconnected: a service that does not answer must not keep them waiting.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), options.timeoutMs ?? REVOKE_TIMEOUT_MS);
    });
    const revoked = await Promise.race([
      revokeRefreshToken(env, stored.clientId, stored.refreshToken, options.attempts ?? 3).catch(() => false),
      tooLate,
    ]);
    clearTimeout(timer);
    // Signed out on purpose: no hint is kept for the next sign-in.
    await forgetCredentials(accountId, "registration");
    return { revoked };
  });
}

/** Records that the user dismissed the first-sign-in notice of the account. */
export async function markChatGptWelcomed(accountId: string): Promise<void> {
  const account = await getAiAccount(accountId);
  const registration = account ? readRegistration(account.meta) : null;
  if (!account || !registration || registration.welcomed) return;
  await updateAiAccount(accountId, { meta: withRegistration(account.meta, { ...registration, welcomed: true }) });
}

/** Forgets what this module keeps in memory (tests). */
export function resetChatGptAuthState(): void {
  hostId = null;
  signInRunning = false;
  renewals.clear();
  unsavedRenewals.clear();
  discoveries.clear();
  keySets.clear();
}
