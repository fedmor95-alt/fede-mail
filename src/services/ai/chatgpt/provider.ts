import { AiError, toAiError, type AiErrorCode } from "../errors";
import { checkWith, classify } from "../providers/shared";
import type { AiProviderClient, AiRequest, ModelOption } from "../types";
import { getChatGptAccessToken } from "./auth";
import { CHATGPT_ENDPOINTS, tauriTransport, type FetchLike } from "./config";
import {
  clearChatGptPlanPause,
  getChatGptPlanPause,
  pauseChatGptPlan,
  type ChatGptPlanPauseReason,
} from "./pause";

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
  /** Milliseconds since the epoch; defaults to the computer's clock. */
  now?: () => number;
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
const NO_MODELS = "ChatGPT non elenca nessun modello per questo account.";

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
 * Reads a failure of the plan-usage route: the error the router acts on,
 * and whether it is one of the answers after which nothing more should be
 * sent on the plan for a while. The codes OpenAI documents for this route
 * decide first; then the HTTP status.
 */
function explain(failure: ChatGptFailure): { error: AiError; pause: ChatGptPlanPauseReason | null } {
  const { status, code, param, message } = failure;
  const detail = [status ? `HTTP ${status}` : "stream", code, param, message].filter(Boolean).join(" · ");
  const plain = (error: AiError) => ({ error, pause: null });

  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return { error: new AiError("QUOTA_EXCEEDED", USAGE_LIMIT, detail), pause: "usage_limit" };
    case "subscription_sharing_user_not_eligible":
      return { error: new AiError("AUTH_ERROR", NOT_ELIGIBLE, detail), pause: "not_eligible" };
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return plain(new AiError("NETWORK_ERROR", USAGE_UNAVAILABLE, detail));
    case "subscription_sharing_unsupported_capability":
      return plain(
        param === "model"
          ? new AiError("MODEL_NOT_FOUND", MODEL_UNSUPPORTED, detail)
          : new AiError("BAD_RESPONSE", UNSUPPORTED, detail),
      );
    case "subscription_sharing_route_not_supported":
      return plain(new AiError("BAD_RESPONSE", UNSUPPORTED, detail));
    case "subscription_sharing_invalid_user":
      return plain(new AiError("AUTH_ERROR", SIGN_IN_AGAIN, detail));
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
      return { error: new AiError("AUTH_ERROR", NO_PERMISSION, detail), pause: "no_permission" };
  }

  if (status === null) {
    const known = code ? STREAM_CODES[code] : undefined;
    return plain(known ? new AiError(known, undefined, detail) : new AiError("NETWORK_ERROR", INTERRUPTED, detail));
  }

  // No documented code: the status decides, read with whatever generic code came along.
  const generic = toAiError({ status, code: code ?? undefined, message: message ?? undefined }, "chatgpt");
  switch (status) {
    case 401:
      return plain(new AiError("AUTH_ERROR", SIGN_IN_AGAIN, detail));
    case 403:
      return { error: new AiError("AUTH_ERROR", NOT_ALLOWED_HERE, detail), pause: "not_allowed" };
    case 503:
      return plain(new AiError("NETWORK_ERROR", SERVICE_UNAVAILABLE, detail));
    default:
      return plain(new AiError(generic.code, undefined, detail));
  }
}

/**
 * Turns a failure of the plan-usage route into the error the router acts on.
 * Every one of them makes the router go on to the next step of the line.
 */
export function chatGptError(failure: ChatGptFailure): AiError {
  return explain(failure).error;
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
  const handleLine = (line: string) => {
    if (line === "") {
      dispatch();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
    // `event:`, `id:` and comments carry nothing the JSON does not repeat in `type`
  };

  // A line ends with CRLF, LF or CR alone. A CR at the very end of what has
  // arrived waits for the next piece, which may begin with its LF.
  let buffer = "";
  const feed = (piece: string, last: boolean) => {
    buffer += piece;
    for (;;) {
      const end = buffer.search(/[\r\n]/);
      if (end === -1) break;
      const isCr = buffer[end] === "\r";
      if (isCr && end === buffer.length - 1 && !last) break;
      handleLine(buffer.slice(0, end));
      buffer = buffer.slice(end + (isCr && buffer[end + 1] === "\n" ? 2 : 1));
    }
    if (last) {
      if (buffer) handleLine(buffer);
      buffer = "";
      dispatch();
    }
  };

  if (!res.body) {
    feed(await res.text(), true);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      feed(decoder.decode(value, { stream: true }), false);
    }
    feed(decoder.decode(), true);
  } catch (err) {
    // Stop the download when the stream is abandoned half way.
    reader.cancel().catch(() => {});
    throw err;
  }
}

/** What an error object that arrived inside a stream says. */
function streamFailure(error: unknown): ChatGptFailure {
  const value = record(error);
  return {
    status: null,
    code: text(value?.code) ?? text(value?.type),
    param: text(value?.param),
    message: text(value?.message),
  };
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
  const now = options.now ?? (() => Date.now());

  /**
   * The error for a failure, noting first the answers that say to stop
   * using the plan for now: until that pause is over, `generate` gives the
   * same error back without sending anything.
   */
  const fail = (failure: ChatGptFailure): AiError => {
    const { error, pause } = explain(failure);
    if (pause) {
      pauseChatGptPlan(
        options.accountId,
        { reason: pause, code: error.code, message: error.message, detail: error.detail },
        now(),
      );
    }
    return error;
  };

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
      if (renewed === token) throw fail(refusal);
      res = await send(renewed);
    }
    if (!res.ok) throw fail(await readFailure(res));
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
    // Not the documented shape: the API's usual list (`data`, each with an `id`) is read too.
    if (Array.isArray(body?.data)) {
      return body.data.flatMap((entry): ModelOption[] => {
        const id = text(record(entry)?.id);
        return id ? [{ id, label: id }] : [];
      });
    }
    return [];
  }

  return {
    async generate(req: AiRequest): Promise<string> {
      if (!model) throw new AiError("MODEL_NOT_FOUND", "Scegli un modello per questo account.");
      // After a used-up plan (or a plan that may not be used from here) nothing
      // is sent until the pause is over: the mail text would travel for nothing.
      const paused = getChatGptPlanPause(options.accountId, now());
      if (paused) throw new AiError(paused.code, paused.message, paused.detail);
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
              throw fail(streamFailure(record(event.response)?.error));
            case "error":
              throw fail(streamFailure(event.error ?? event));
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
        // An answer in full: whatever held the plan back before is over.
        clearChatGptPlanPause(options.accountId);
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
      // An account that lists no model cannot be given one on a line: that is not "working".
      return checkWith("chatgpt", async () => {
        if ((await listModels()).length === 0) throw new AiError("MODEL_NOT_FOUND", NO_MODELS);
      });
    },
  };
}
