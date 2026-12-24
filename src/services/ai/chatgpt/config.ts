/**
 * Sign in with ChatGPT, plan usage for open-source and locally run apps: the
 * values the documentation fixes (developers.openai.com/siwc). The flow is
 * implemented from that documentation; OpenAI's devkit is not used.
 */

export const CHATGPT_ISSUER = "https://auth.openai.com";

/** The audience the access token is asked for, and the base of the API it is used on. */
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";

/** Identity scopes, then the ones that allow plan usage. */
export const CHATGPT_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
] as const;

/** Without this one a sign-in identifies the user but may not use the plan. */
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";

/** The entry point of a first registration; never saved, never used for tokens. */
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";

/** The app's own name, the same on every installation. */
export const AGENT_NAME = "Velo Fedmor";

/** Only the port of the callback address may change between sign-ins. */
export const CALLBACK_HOST = "127.0.0.1";
export const CALLBACK_PATH = "/auth/callback";
/** Tried in order; 0 asks the system for any free port. */
export const CALLBACK_PORTS = [1455, 1456, 1457, 1458, 0];

/** Where the user reviews usage and the limits of each app. */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

export interface ChatGptEndpoints {
  /** Must be exactly the `iss` of the ID tokens and the `issuer` of the discovery document. */
  issuer: string;
  authorizeUrl: string;
  tokenUrl: string;
  /** Gives the addresses of the signing keys and of the revocation endpoint. */
  discoveryUrl: string;
  /** The Responses API and the model list live under it. */
  apiBaseUrl: string;
}

export const CHATGPT_ENDPOINTS: ChatGptEndpoints = {
  issuer: CHATGPT_ISSUER,
  authorizeUrl: `${CHATGPT_ISSUER}/api/accounts/authorize`,
  tokenUrl: `${CHATGPT_ISSUER}/api/accounts/oauth/token`,
  discoveryUrl: `${CHATGPT_ISSUER}/.well-known/openid-configuration`,
  apiBaseUrl: CHATGPT_RESOURCE,
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** What a form posted to an OAuth endpoint came back with, whatever the status. */
export interface FormResponse {
  status: number;
  body: unknown;
}

/**
 * Everything that leaves the webview. In the app the requests go out from
 * Rust (no CSP, no CORS, no browser `Origin`); tests put local fakes here.
 */
export interface ChatGptTransport {
  fetch: FetchLike;
  postForm(url: string, fields: Record<string, string>): Promise<FormResponse>;
  /** Binds the loopback callback on the first free port and returns it. */
  listen(ports: number[], path: string): Promise<number>;
  /** Resolves with every query parameter of the callback that carries `state`. */
  waitForCallback(port: number, state: string, timeoutSecs: number): Promise<Record<string, string>>;
  cancelCallback(port: number): Promise<void>;
  /** Opens the system browser. */
  openUrl(url: string): Promise<void>;
}

async function pluginFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const { fetch } = await import("@tauri-apps/plugin-http");
  const headers = new Headers(init.headers);
  // The plugin adds the webview's origin to every request; an empty Origin
  // tells it to send none, as any program that is not a web page does.
  if (!headers.has("Origin")) headers.set("Origin", "");
  return fetch(input, { ...init, headers });
}

export const tauriTransport: ChatGptTransport = {
  fetch: pluginFetch,
  async postForm(url, fields) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<FormResponse>("oauth_post_form", { url, fields });
  },
  async listen(ports, path) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<number>("oauth_listen", { ports, path });
  },
  async waitForCallback(port, state, timeoutSecs) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<Record<string, string>>("oauth_wait", { port, state, timeoutSecs });
  },
  async cancelCallback(port) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("oauth_cancel", { port });
  },
  async openUrl(url) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  },
};

export interface ChatGptEnv {
  endpoints: ChatGptEndpoints;
  transport: ChatGptTransport;
  /** Milliseconds since the epoch. */
  now: () => number;
  /** Resolves after the given milliseconds: the pause before something is tried again. */
  wait: (ms: number) => Promise<void>;
}

export const defaultChatGptEnv: ChatGptEnv = {
  endpoints: CHATGPT_ENDPOINTS,
  transport: tauriTransport,
  now: () => Date.now(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The app's own environment with the given parts replaced. */
export function chatGptEnv(overrides: Partial<ChatGptEnv> = {}): ChatGptEnv {
  return { ...defaultChatGptEnv, ...overrides };
}
