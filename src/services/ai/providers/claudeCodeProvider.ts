import { Channel, invoke } from "@tauri-apps/api/core";
import { AiError } from "../errors";
import type { AiMessage, AiProviderClient, AiRequest } from "../types";
import { checkWith, truncatedAnswer } from "./shared";

const NOT_INSTALLED =
  "Claude Code non è installato su questo computer. Installalo da claude.com/claude-code, accedi e riprova.";
const NOT_SIGNED_IN =
  "Claude Code non è collegato al tuo abbonamento. Apri un terminale, scrivi claude e accedi con il tuo account Claude.";
const PLAN_LIMIT = "Hai raggiunto il limite del tuo abbonamento Claude. Riprende da solo quando il limite si azzera.";
const FAILED = "Claude Code non ha completato la richiesta. Riprova.";

interface ClaudeCodeStatus {
  installed: boolean;
  signedIn: boolean;
  plan: string | null;
}

type Json = Record<string, unknown>;

function object(value: unknown): Json {
  return value !== null && typeof value === "object" ? (value as Json) : {};
}

/**
 * The program takes one message per run. A conversation goes in it as JSON,
 * so that nothing written in a turn can pass for another turn.
 */
export function asOneMessage(messages: AiMessage[]): string {
  if (messages.length === 1) return messages[0]!.content;
  return [
    "This is the conversation so far, as a JSON list of turns, oldest first.",
    "Write the assistant's next turn: speak directly to the user, in the language of their last turn unless your instructions name another.",
    "Do not mention this list or comment on the request. Plain text, not JSON, unless you were asked for JSON.",
    "",
    JSON.stringify(messages.map(({ role, content }) => ({ role, content }))),
  ].join("\n");
}

/** What the program calls the failure, in the app's terms. */
function failure(name: string, status: unknown, wording: string): AiError {
  const make = (code: ConstructorParameters<typeof AiError>[0], message?: string) => new AiError(code, message, wording);
  if (name === "authentication_failed" || name === "oauth_org_not_allowed" || status === 401 || status === 403) {
    return make("AUTH_ERROR", NOT_SIGNED_IN);
  }
  if (name === "model_not_found" || status === 404) return make("MODEL_NOT_FOUND");
  // The plan's limit and a busy moment have the same name and status: only the wording tells them apart.
  if (name === "billing_error" || status === 402 || /limit.*reset|(hit|reached) your .*limit|usage limit/i.test(wording)) {
    return make("QUOTA_EXCEEDED", PLAN_LIMIT);
  }
  if (name === "rate_limit" || status === 429) return make("RATE_LIMITED");
  if (/prompt is too long/i.test(wording) || status === 413) return make("CONTEXT_TOO_LONG");
  if (name === "server_error" || name === "overloaded" || (typeof status === "number" && status >= 500)) {
    return make("NETWORK_ERROR");
  }
  return make("BAD_RESPONSE", FAILED);
}

/** Reads the program's output, one JSON document per line. */
class Answer {
  private error = "";
  private result: Json | null = null;
  private stopReason: unknown = null;

  constructor(private readonly req: AiRequest) {}

  read(line: string): void {
    let doc: Json;
    try {
      doc = object(JSON.parse(line));
    } catch {
      return; // Not all it prints is for programs to read.
    }
    this.req.onActivity?.();
    if (doc.type === "stream_event") {
      const event = object(doc.event);
      const delta = object(event.delta);
      if (event.type === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string") {
        this.req.onDelta?.(delta.text);
      }
      if (event.type === "message_delta" && delta.stop_reason) this.stopReason = delta.stop_reason;
    } else if (doc.type === "assistant" && typeof doc.error === "string") {
      this.error = doc.error;
    } else if (doc.type === "result") {
      this.result = doc;
    }
  }

  text(): string {
    const { result } = this;
    if (!result) throw new AiError("BAD_RESPONSE", FAILED);
    const stop = result.stop_reason ?? this.stopReason;
    if (stop === "refusal") throw new AiError("REFUSED");
    const text = typeof result.result === "string" ? result.result : "";
    if (result.is_error || result.subtype !== "success") throw failure(this.error, result.api_error_status, text);
    if (stop === "max_tokens" || stop === "model_context_window_exceeded") throw truncatedAnswer();
    return text;
  }
}

function startFailure(err: unknown): AiError {
  const reason = typeof err === "string" ? err : err instanceof Error ? err.message : "";
  if (reason === "cancelled") return new AiError("ABORTED");
  if (reason === "timeout") return new AiError("TIMEOUT");
  if (reason === "not_installed") return new AiError("NOT_CONFIGURED", NOT_INSTALLED);
  return new AiError("BAD_RESPONSE", FAILED, reason);
}

/**
 * Claude on the user's own plan, through the Claude Code program they
 * installed and signed in to (see `src-tauri/src/claude_code.rs`).
 */
export function createClaudeCodeProvider(model: string): AiProviderClient {
  return {
    async generate(req: AiRequest): Promise<string> {
      if (req.signal?.aborted) throw new AiError("ABORTED");
      const id = crypto.randomUUID();
      const answer = new Answer(req);
      const onLine = new Channel<string>();
      onLine.onmessage = (line) => {
        if (!req.signal?.aborted) answer.read(line);
      };
      const cancel = () => void invoke("claude_code_cancel", { id }).catch(() => {});
      req.signal?.addEventListener("abort", cancel, { once: true });
      try {
        await invoke("claude_code_run", { id, model, system: req.system, prompt: asOneMessage(req.messages), onLine });
      } catch (err) {
        throw req.signal?.aborted ? new AiError("ABORTED") : startFailure(err);
      } finally {
        req.signal?.removeEventListener("abort", cancel);
      }
      if (req.signal?.aborted) throw new AiError("ABORTED");
      return answer.text();
    },

    // The program does not list them: the curated ones are offered.
    async listModels() {
      return [];
    },

    check() {
      return checkWith("claude_code", async () => {
        let status: ClaudeCodeStatus;
        try {
          status = await invoke<ClaudeCodeStatus>("claude_code_status");
        } catch (err) {
          throw startFailure(err);
        }
        if (!status.installed) throw new AiError("NOT_CONFIGURED", NOT_INSTALLED);
        if (!status.signedIn) throw new AiError("AUTH_ERROR", NOT_SIGNED_IN);
      });
    },
  };
}
