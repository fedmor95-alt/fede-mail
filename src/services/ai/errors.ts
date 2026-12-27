import { isLocalKind, type AiAccountKind } from "./types";

export type AiErrorCode =
  | "NOT_CONFIGURED"
  | "AUTH_ERROR"
  | "RATE_LIMITED"
  | "QUOTA_EXCEEDED"
  /** The day's limit of automatic jobs, set in this app, is reached. */
  | "DAILY_LIMIT"
  | "NETWORK_ERROR"
  | "REFUSED"
  | "MODEL_NOT_FOUND"
  | "CONTEXT_TOO_LONG"
  | "TIMEOUT"
  | "ABORTED"
  | "BAD_RESPONSE";

/** The sentence shown to the user for each code. */
const MESSAGES: Record<AiErrorCode, string> = {
  NOT_CONFIGURED: "Nessun account AI è pronto. Aggiungine uno nelle impostazioni.",
  AUTH_ERROR: "La chiave non è valida o è scaduta.",
  RATE_LIMITED: "Troppe richieste in poco tempo. Riprova tra un minuto.",
  QUOTA_EXCEEDED: "Hai raggiunto il limite di utilizzo di questo account.",
  DAILY_LIMIT: "I lavori automatici hanno raggiunto il limite di oggi. Riprendono domani.",
  NETWORK_ERROR: "Il servizio AI non è raggiungibile. Controlla la connessione.",
  REFUSED: "Il modello ha rifiutato la richiesta.",
  MODEL_NOT_FOUND: "Il modello scelto non esiste o non è disponibile per questo account.",
  CONTEXT_TOO_LONG: "Il testo è troppo lungo per questo modello.",
  TIMEOUT: "Il modello non ha risposto in tempo.",
  ABORTED: "Richiesta annullata.",
  BAD_RESPONSE: "La risposta del modello non era utilizzabile. Riprova.",
};

/** What the general "check the connection" sentence cannot say of a program the user runs themselves. */
const LOCAL_UNREACHABLE =
  "Il programma non risponde a questo indirizzo: controlla che sia acceso (Ollama, LM Studio...) e che l'indirizzo sia giusto.";
const LOCAL_FAILED =
  "Il programma che fa girare il modello ha risposto con un errore. Controlla che il modello sia caricato e riprova.";

export interface AiAttempt {
  accountId: string;
  model: string;
  error: AiErrorCode;
}

/**
 * `message` is always the Italian sentence for the user (the default one for
 * the code unless a more precise one is given). The provider's own wording
 * goes in `detail`, for logs only.
 */
export class AiError extends Error {
  code: AiErrorCode;
  detail?: string;
  /** Set by the router when every step of the line failed. */
  attempts?: AiAttempt[];

  constructor(code: AiErrorCode, message?: string, detail?: string) {
    super(message || MESSAGES[code]);
    this.name = "AiError";
    this.code = code;
    this.detail = detail;
  }
}

/** The Italian sentence to show for any error thrown by an AI call. */
export function aiErrorMessage(err: unknown): string {
  if (err instanceof AiError) return err.message;
  return MESSAGES[toAiError(err).code];
}

/** Answers that would be the same if the same text were sent again. */
const SAME_AGAIN: ReadonlySet<AiErrorCode> = new Set<AiErrorCode>(["REFUSED", "CONTEXT_TOO_LONG", "BAD_RESPONSE"]);

/**
 * Whether every model of the line turned this text down, or answered it with
 * something unusable: what failed is the text, not the service.
 */
export function failedOnContent(err: unknown): boolean {
  if (!(err instanceof AiError)) return false;
  return [err.code, ...(err.attempts ?? []).map((attempt) => attempt.error)].every((code) => SAME_AGAIN.has(code));
}

/** What the user can only put right in the AI settings: no account, an empty line, a switch, a key, a model that is gone. */
const FIXED_IN_SETTINGS: ReadonlySet<AiErrorCode> = new Set<AiErrorCode>([
  "NOT_CONFIGURED",
  "AUTH_ERROR",
  "MODEL_NOT_FOUND",
]);

export function isFixedInAiSettings(err: unknown): boolean {
  return err instanceof AiError && FIXED_IN_SETTINGS.has(err.code);
}

export function aiErrorMessageForCode(code: AiErrorCode): string {
  return MESSAGES[code];
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Machine-readable names carried by an SDK or HTTP error: OpenAI puts `code`
 * and `type` on the error, Anthropic `type` / `errorCode` and the JSON body
 * in `error`, Gemini a JSON body with `error.status`.
 */
function errorTokens(err: unknown): string {
  const body = field(err, "error");
  const inner = field(body, "error");
  return [
    field(err, "code"),
    field(err, "type"),
    field(err, "errorCode"),
    field(body, "code"),
    field(body, "type"),
    field(body, "status"),
    field(inner, "code"),
    field(inner, "type"),
    field(inner, "status"),
  ]
    .map(text)
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

const QUOTA_TOKENS = [
  "insufficient_quota",
  "billing",
  "credit",
  "usage_limit",
  "quota_exceeded",
  "payment_required",
];
const CONTEXT_TOKENS = [
  "context_length_exceeded",
  "context_window",
  "request_too_large",
  "string_above_max_length",
  "exceed_context_size",
];
const MODEL_TOKENS = ["model_not_found", "not_found_error", "model_not_supported"];

function hasAny(haystack: string, needles: string[]): boolean {
  return needles.some((n) => haystack.includes(n));
}

function fromStatus(status: number, err: unknown, kind?: AiAccountKind): AiErrorCode {
  const tokens = errorTokens(err);
  if (status >= 400 && status < 500 && hasAny(tokens, QUOTA_TOKENS)) return "QUOTA_EXCEEDED";
  switch (status) {
    case 401:
    case 403:
      return "AUTH_ERROR";
    case 402:
      return "QUOTA_EXCEEDED";
    case 404:
      return "MODEL_NOT_FOUND";
    case 408:
    case 504:
      return "TIMEOUT";
    case 413:
      return "CONTEXT_TOO_LONG";
    case 429:
      return "RATE_LIMITED";
    case 400:
    case 422: {
      if (hasAny(tokens, CONTEXT_TOKENS)) return "CONTEXT_TOO_LONG";
      if (hasAny(tokens, MODEL_TOKENS)) return "MODEL_NOT_FOUND";
      // A 400 carries no finer status, and some servers say what went wrong
      // only in the wording: llama.cpp and LM Studio for an over-long prompt,
      // Anthropic for an empty balance, Gemini for a bad key. This is the one
      // place where the message is read, and only for those three questions.
      const wording = `${text(field(err, "message"))} ${text(field(field(err, "error"), "message"))}`;
      if (/context (length|window|size)|maximum context|too many tokens|prompt is too long/i.test(wording)) {
        return "CONTEXT_TOO_LONG";
      }
      if (/credit balance/i.test(wording)) return "QUOTA_EXCEEDED";
      // Gemini answers 400 INVALID_ARGUMENT (not 401) to a malformed key.
      if (kind === "gemini" && /api key not valid|api_key_invalid/i.test(wording)) {
        return "AUTH_ERROR";
      }
      return "BAD_RESPONSE";
    }
    default:
      return status >= 500 ? "NETWORK_ERROR" : "BAD_RESPONSE";
  }
}

/**
 * Classifies anything a provider can throw. The HTTP status and the error's
 * machine-readable names decide; the wording is read only inside a 400,
 * which has no finer status (see fromStatus).
 */
export function toAiError(err: unknown, kind?: AiAccountKind): AiError {
  if (err instanceof AiError) return err;

  const name = text(field(err, "name"));
  const constructorName = text(field(field(err, "constructor"), "name"));
  const detail = err instanceof Error ? err.message : typeof err === "string" ? err : undefined;
  const make = (code: AiErrorCode, message?: string) => new AiError(code, message, detail);
  const local = kind !== undefined && isLocalKind(kind);

  if (name === "AbortError" || constructorName === "APIUserAbortError") return make("ABORTED");
  if (name === "TimeoutError" || constructorName === "APIConnectionTimeoutError") return make("TIMEOUT");

  const status = field(err, "status");
  if (typeof status === "number" && status > 0) {
    const code = fromStatus(status, err, kind);
    return make(code, local && code === "NETWORK_ERROR" ? LOCAL_FAILED : undefined);
  }

  // No status: the request never got an HTTP answer (DNS, refused connection,
  // CORS, server down) or the SDK failed before sending.
  return make("NETWORK_ERROR", local ? LOCAL_UNREACHABLE : undefined);
}
