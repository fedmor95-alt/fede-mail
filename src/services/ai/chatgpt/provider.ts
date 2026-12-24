import { AiError, toAiError, type AiErrorCode } from "../errors";
import { checkWith, classify } from "../providers/shared";
import type { AiProviderClient, AiRequest, ModelOption } from "../types";
import { getChatGptAccessToken } from "./auth";
import { CHATGPT_ENDPOINTS, tauriTransport, type FetchLike } from "./config";

export interface ChatGptProviderOptions {
  accountId: string;
  /** The `slug` of one of the models the account lists. */
  model: string;
  /** Defaults to the account's saved access token, renewed when it is about to expire. */
  getAccessToken?: (options?: { rejected?: string }) => Promise<string>;
  /** Defaults to `https://api.openai.com/v1`. */
  apiBaseUrl?: string;
  /** Defaults to the Tauri HTTP plugin (requests leave from Rust: no CSP, no CORS). */
  fetch?: FetchLike;
}

const USAGE_LIMIT =
  "Hai raggiunto il limite di utilizzo del piano ChatGPT, o quello che hai fissato per questa app. Lo controlli su chatgpt.com, in Impostazioni → Utilizzo.";
const NOT_ELIGIBLE =
  "Il tuo account ChatGPT non può usare il piano da altre app: serve un piano Plus o Pro, e lo spazio di lavoro deve permetterlo.";
const NOT_ALLOWED_HERE =
  "ChatGPT non permette di usare il piano da qui: può dipendere dal paese o dalle regole del tuo account.";
const NO_PERMISSION =
  "Questo accesso non ha il permesso di usare il piano ChatGPT. Disconnetti l'account e accedi di nuovo.";
const SIGN_IN_AGAIN = "ChatGPT non ha accettato l'accesso. Apri le impostazioni e accedi di nuovo.";
const USAGE_UNAVAILABLE =
  "ChatGPT non riesce a controllare l'utilizzo del piano in questo momento. Riprova tra poco.";
const SERVICE_UNAVAILABLE = "L'uso del piano ChatGPT non è disponibile in questo momento. Riprova tra poco.";
const UNSUPPORTED = "ChatGPT non accetta questa richiesta con il piano.";
const MODEL_UNSUPPORTED = "Questo modello non si può usare con il piano ChatGPT. Scegline un altro.";
const INTERRUPTED = "La risposta di ChatGPT si è interrotta a metà.";
const INCOMPLETE = "La risposta di ChatGPT è rimasta incompleta.";

/** What a failed request, or a failed stream, said about itself. */
export interface ChatGptFailure {
  /** The HTTP status, or null for a failure that arrived inside a stream that had opened with 200. */
  status: number | null;
  code: string | null;
  param: string | null;
  message: string | null;
}

/** Codes that arrive inside a stream, where there is no HTTP status to go by. */
const STREAM_CODES: Record<string, AiErrorCode> = {
  rate_limit_exceeded: "RATE_LIMITED",
  insufficient_quota: "QUOTA_EXCEEDED",
  context_length_exceeded: "CONTEXT_TOO_LONG",
  model_not_found: "MODEL_NOT_FOUND",
  content_policy_violation: "REFUSED",
  content_filter: "REFUSED",
};

/**
 * Turns a failure of the plan-usage route into the error the router acts on.
 * The codes OpenAI documents for this route decide first; then the HTTP
 * status. Every one of them makes the router go on to the next step of the
 * line, and the first three also pause the account for a while.
 */
export function chatGptError(failure: ChatGptFailure): AiError {
  const { status, code, param, message } = failure;
  const detail = [status ? `HTTP ${status}` : "stream", code, param, message].filter(Boolean).join(" · ");

  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return new AiError("QUOTA_EXCEEDED", USAGE_LIMIT, detail);
    case "subscription_sharing_user_not_eligible":
      return new AiError("AUTH_ERROR", NOT_ELIGIBLE, detail);
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return new AiError("NETWORK_ERROR", USAGE_UNAVAILABLE, detail);
    case "subscription_sharing_unsupported_capability":
      return param === "model"
        ? new AiError("MODEL_NOT_FOUND", MODEL_UNSUPPORTED, detail)
        : new AiError("BAD_RESPONSE", UNSUPPORTED, detail);
    case "subscription_sharing_route_not_supported":
      return new AiError("BAD_RESPONSE", UNSUPPORTED, detail);
    case "subscription_sharing_invalid_user":
      return new AiError("AUTH_ERROR", SIGN_IN_AGAIN, detail);
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
      return new AiError("AUTH_ERROR", NO_PERMISSION, detail);
  }

  if (status === null) {
    const known = code ? STREAM_CODES[code] : undefined;
    return known ? new AiError(known, undefined, detail) : new AiError("NETWORK_ERROR", INTERRUPTED, detail);
  }

  // No documented code: the status decides, read with whatever generic code came along.
  const generic = toAiError({ status, code: code ?? undefined, message: message ?? undefined }, "chatgpt");
  switch (status) {
    case 401:
      return new AiError("AUTH_ERROR", SIGN_IN_AGAIN, detail);
    case 403:
      return new AiError("AUTH_ERROR", NOT_ALLOWED_HERE, detail);
    case 503:
      return new AiError("NETWORK_ERROR", SERVICE_UNAVAILABLE, detail);
    default:
      return new AiError(generic.code, undefined, detail);
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * Reads the body of an answer that is not a success. The Responses layer
 * sends `{error: {code, message, param}}`; admission to the plan-usage route
 * can refuse earlier with `{detail: "..."}`, which has no code.
 */
async function readFailure(res: Response): Promise<ChatGptFailure> {
  const failure: ChatGptFailure = { status: res.status, code: null, param: null, message: null };
  try {
    const body = record(JSON.parse(await res.text()));
    const error = record(body?.error);
    if (error) {
      failure.code = text(error.code) ?? text(error.type);
      failure.param = text(error.param);
      failure.message = text(error.message);
    } else {
      failure.message = text(body?.error) ?? text(body?.detail) ?? text(body?.message);
    }
  } catch {
    // no readable body: the status is all there is
  }
  return failure;
}

/** The request body: only what the plan-usage route accepts. */
export function buildResponsesBody(model: string, req: Pick<AiRequest, "system" | "messages">): Record<string, unknown> {
  return {
    model,
    // The system text goes here: system-role items in `input` are rejected.
    ...(req.system ? { instructions: req.system } : {}),
    input: req.messages.map((message) => ({ role: message.role, content: message.content })),
    store: false,
    stream: true,
  };
}

/** Calls `onEvent` with the JSON of every server-sent event of the answer. */
async function readEvents(res: Response, onEvent: (event: Record<string, unknown>) => void): Promise<void> {
  let data: string[] = [];
  const dispatch = () => {
    if (data.length === 0) return;
    const payload = data.join("\n");
    data = [];
    if (payload === "[DONE]") return;
    let event: Record<string, unknown> | null;
    try {
      event = record(JSON.parse(payload));
    } catch {
      return; // a keep-alive or a damaged event: nothing to read
    }
    if (event) onEvent(event);
  };
  const handleLine = (raw: string) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") {
      dispatch();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
    // `event:`, `id:` and comments carry nothing the JSON does not repeat in `type`
  };

  if (!res.body) {
    for (const line of (await res.text()).split("\n")) handleLine(line);
    dispatch();
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) handleLine(buffer);
    dispatch();
  } catch (err) {
    // Stop the download when the stream is abandoned half way.
    reader.cancel().catch(() => {});
    throw err;
  }
}

function streamFailure(error: unknown): AiError {
  const value = record(error);
  return chatGptError({
    status: null,
    code: text(value?.code) ?? text(value?.type),
    param: text(value?.param),
    message: text(value?.message),
  });
}

/** The text of a finished response, for a stream that sent no deltas. */
function outputText(response: Record<string, unknown> | null): { text: string; refused: boolean } {
  let out = "";
  let refused = false;
  const items = Array.isArray(response?.output) ? response.output : [];
  for (const item of items) {
    const content = record(item)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const value = record(part);
      if (value?.type === "output_text" && typeof value.text === "string") out += value.text;
      if (value?.type === "refusal") refused = true;
    }
  }
  return { text: out, refused };
}

/**
 * The ChatGPT plan through the public Responses API, with the OAuth access
 * token of a Sign in with ChatGPT account. The route takes streaming
 * requests only, stores nothing, and rejects several ordinary fields (see
 * `buildResponsesBody`): there is no answer-length cap to pass on, so
 * `maxTokens` is not used.
 */
export function createChatGptProvider(options: ChatGptProviderOptions): AiProviderClient {
  const { model } = options;
  const base = (options.apiBaseUrl ?? CHATGPT_ENDPOINTS.apiBaseUrl).replace(/\/+$/, "");
  const doFetch = options.fetch ?? tauriTransport.fetch;
  const getToken =
    options.getAccessToken ?? ((tokenOptions) => getChatGptAccessToken(options.accountId, tokenOptions));

  /** Sends the request with the account's token; a refused token is renewed once and the request repeated. */
  const call = async (path: string, init: RequestInit): Promise<Response> => {
    const send = (token: string) =>
      doFetch(`${base}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
      });

    const token = await getToken();
    let res = await send(token);
    if (res.status === 401) {
      const refusal = await readFailure(res);
      // Either the renewal says the session is over (and throws), or it gives another token to try once.
      const renewed = await getToken({ rejected: token });
      if (renewed === token) throw chatGptError(refusal);
      res = await send(renewed);
    }
    if (!res.ok) throw chatGptError(await readFailure(res));
    return res;
  };

  async function listModels(): Promise<ModelOption[]> {
    const res = await call("/models", { method: "GET", headers: { Accept: "application/json" } });
    const body = record(await res.json());
    // The account's own catalogue, in the server's order: only the models meant to be shown.
    if (Array.isArray(body?.models)) {
      return body.models.flatMap((entry): ModelOption[] => {
        const value = record(entry);
        const slug = text(value?.slug);
        if (!slug || value?.visibility !== "list") return [];
        return [{ id: slug, label: text(value.display_name) ?? slug }];
      });
    }
    return [];
  }

  return {
    async generate(req: AiRequest): Promise<string> {
      if (!model) throw new AiError("MODEL_NOT_FOUND", "Scegli un modello per questo account.");
      try {
        const res = await call("/responses", {
          method: "POST",
          signal: req.signal,
          headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify(buildResponsesBody(model, req)),
        });
        req.onActivity?.();

        let answer = "";
        let completed = false;
        let refused = false;
        await readEvents(res, (event) => {
          req.onActivity?.();
          switch (event.type) {
            case "response.output_text.delta":
              if (typeof event.delta === "string" && event.delta) {
                answer += event.delta;
                req.onDelta?.(event.delta);
              }
              break;
            case "response.refusal.delta":
            case "response.refusal.done":
              refused = true;
              break;
            case "response.completed": {
              completed = true;
              const finished = outputText(record(event.response));
              if (finished.refused) refused = true;
              if (!answer && finished.text) {
                answer = finished.text;
                req.onDelta?.(finished.text);
              }
              break;
            }
            case "response.failed":
              throw streamFailure(record(event.response)?.error);
            case "error":
              throw streamFailure(event.error ?? event);
            case "response.incomplete": {
              const reason = text(record(record(event.response)?.incomplete_details)?.reason);
              throw reason === "content_filter"
                ? new AiError("REFUSED", undefined, reason)
                : new AiError("BAD_RESPONSE", INCOMPLETE, reason ?? undefined);
            }
          }
        });

        // Only `response.completed` says the answer is whole.
        if (!completed) throw new AiError("NETWORK_ERROR", INTERRUPTED, "stream ended without response.completed");
        if (refused && !answer.trim()) throw new AiError("REFUSED");
        return answer;
      } catch (err) {
        throw classify(err, "chatgpt", req.signal);
      }
    },

    async listModels(): Promise<ModelOption[]> {
      try {
        return await listModels();
      } catch (err) {
        throw classify(err, "chatgpt");
      }
    },

    check() {
      return checkWith("chatgpt", listModels);
    },
  };
}
