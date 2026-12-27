import type { AiAccountKind, AiProviderClient, AiRequest, ModelOption } from "../types";
import { DEFAULT_MAX_TOKENS, REASONING_HEADROOM_TOKENS } from "../types";
import { AiError } from "../errors";
import { normalizeBaseUrl } from "./address";
import { checkWith, classify, truncatedAnswer } from "./shared";

/** `maxRedirections` is the Tauri HTTP plugin's own option. */
export type FetchLike = (input: string, init?: RequestInit & { maxRedirections?: number }) => Promise<Response>;

export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey?: string | null;
  /** Free-form: whatever name the server knows the model by. */
  model: string;
  kind?: AiAccountKind;
  /** Defaults to the Tauri HTTP plugin (requests leave from Rust: no CSP, no CORS). */
  fetch?: FetchLike;
}

const REFUSED_BY_SERVER =
  "Il server rifiuta le richieste di questa app. Controlla nelle sue impostazioni da dove accetta le richieste.";

const REDIRECTED =
  "Questo indirizzo rimanda a un altro: per sicurezza non lo seguo. Scrivi nelle impostazioni l'indirizzo finale del server.";

/** An HTTP answer that is not a success, with what the body said about it. */
export class HttpStatusError extends Error {
  status: number;
  code?: string;
  type?: string;

  constructor(status: number, message: string, code?: string, type?: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
    this.code = code;
    this.type = type;
  }
}

async function tauriFetch(): Promise<FetchLike> {
  const { fetch } = await import("@tauri-apps/plugin-http");
  return fetch as FetchLike;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

async function statusError(res: Response): Promise<HttpStatusError> {
  let message = `HTTP ${res.status}`;
  let code: string | undefined;
  let type: string | undefined;
  try {
    const raw = await res.text();
    const body = JSON.parse(raw) as { error?: unknown; message?: unknown };
    // OpenAI style is {error: {message, type, code}}; Ollama sends {error: "text"}.
    if (typeof body.error === "string") {
      message = body.error;
    } else if (body.error && typeof body.error === "object") {
      const e = body.error as Record<string, unknown>;
      message = asString(e.message) ?? message;
      code = asString(e.code);
      type = asString(e.type);
    } else {
      message = asString(body.message) ?? message;
    }
  } catch {
    // no readable body: the status is all there is
  }
  return new HttpStatusError(res.status, message, code, type);
}

interface ChatChunk {
  choices?: {
    delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
    message?: { content?: unknown };
    finish_reason?: unknown;
  }[];
  error?: unknown;
}

/**
 * Some local reasoning models write their thinking inline, as a leading
 * `<think>…</think>` block. It is not part of the answer: this drops it while
 * the text streams.
 */
export function createThinkFilter(emit: (text: string) => void) {
  const OPEN = "<think>";
  const CLOSE = "</think>";
  let state: "start" | "thinking" | "after" | "text" = "start";
  let pending = "";
  let visible = "";

  const out = (text: string) => {
    if (!text) return;
    visible += text;
    emit(text);
  };

  return {
    push(delta: string) {
      pending += delta;
      if (state === "start") {
        const lead = pending.trimStart();
        if (lead.length < OPEN.length && OPEN.startsWith(lead)) return; // could still be the tag
        if (lead.startsWith(OPEN)) {
          state = "thinking";
          pending = lead.slice(OPEN.length);
        } else {
          state = "text";
        }
      }
      if (state === "thinking") {
        const end = pending.indexOf(CLOSE);
        if (end === -1) {
          // keep only what could be the start of the closing tag
          pending = pending.slice(-(CLOSE.length - 1));
          return;
        }
        pending = pending.slice(end + CLOSE.length);
        state = "after";
      }
      if (state === "after") {
        pending = pending.trimStart();
        if (!pending) return;
        state = "text";
      }
      out(pending);
      pending = "";
    },
    /** The answer without the thinking block. */
    finish(): string {
      if (state === "start") out(pending);
      pending = "";
      return visible;
    },
  };
}

async function readEventStream(
  res: Response,
  onChunk: (chunk: ChatChunk) => void,
): Promise<void> {
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(payload) as ChatChunk;
    } catch {
      return; // a keep-alive or a half line: nothing to read
    }
    onChunk(chunk);
  };

  if (!res.body) {
    for (const line of (await res.text()).split("\n")) handleLine(line);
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
    handleLine(buffer + decoder.decode());
  } catch (err) {
    // Stop the download when the stream is abandoned half way.
    reader.cancel().catch(() => {});
    throw err;
  }
}

/**
 * Ollama, LM Studio, llama.cpp and any other server that speaks the OpenAI
 * chat-completions protocol.
 */
export function createOpenAiCompatibleProvider(options: OpenAiCompatibleOptions): AiProviderClient {
  const kind = options.kind ?? "openai_compatible";
  const base = normalizeBaseUrl(options.baseUrl);
  const { model } = options;

  const headers = (viaPlugin: boolean): Record<string, string> => ({
    "Content-Type": "application/json",
    ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
    // The Tauri HTTP plugin adds the app's own origin to every request, and
    // Ollama turns down origins it does not know (in the installed Windows
    // app, http://tauri.localhost) with a 403. An empty Origin tells the
    // plugin to send none (it needs its `unsafe-headers` feature for that).
    ...(viaPlugin ? { Origin: "" } : {}),
  });

  const call = async (path: string, init: RequestInit): Promise<Response> => {
    const doFetch = options.fetch ?? (await tauriFetch());
    // Mail and the key go to the address the user typed, and to no other one it may point to.
    const res = await doFetch(`${base}${path}`, { ...init, headers: headers(!options.fetch), maxRedirections: 0 });
    if (!res.ok) {
      if (res.status >= 300 && res.status < 400) throw new AiError("BAD_RESPONSE", REDIRECTED);
      // No key was sent, so this is not a wrong key: the server does not
      // accept requests from this app at all.
      if (res.status === 403 && !options.apiKey) throw new AiError("NETWORK_ERROR", REFUSED_BY_SERVER);
      throw await statusError(res);
    }
    return res;
  };

  const streamError = (error: unknown): HttpStatusError => {
    const message =
      typeof error === "string" ? error : asString((error as Record<string, unknown> | null)?.message);
    // The server gave up after answering 200: treat it as a server failure.
    return new HttpStatusError(500, message ?? "stream error");
  };

  async function listModels(): Promise<ModelOption[]> {
    const res = await call("/models", { method: "GET" });
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? [])
      .map((m) => asString(m.id))
      .filter((id): id is string => !!id)
      .map((id) => ({ id, label: id }));
  }

  return {
    async generate(req: AiRequest): Promise<string> {
      if (!model) throw new AiError("MODEL_NOT_FOUND", "Scegli un modello per questo account.");
      const streaming = !!req.onDelta;
      try {
        const res = await call("/chat/completions", {
          method: "POST",
          signal: req.signal,
          body: JSON.stringify({
            model,
            // Generic servers know only `max_tokens`.
            max_tokens: (req.maxTokens ?? DEFAULT_MAX_TOKENS) + REASONING_HEADROOM_TOKENS,
            messages: [{ role: "system", content: req.system }, ...req.messages],
            stream: streaming,
          }),
        });
        req.onActivity?.();

        const filter = createThinkFilter((text) => req.onDelta?.(text));
        let finishReason: unknown;
        const isEventStream = (res.headers.get("content-type") ?? "").includes("text/event-stream");

        if (streaming && isEventStream) {
          await readEventStream(res, (chunk) => {
            req.onActivity?.();
            if (chunk.error) throw streamError(chunk.error);
            finishReason = chunk.choices?.[0]?.finish_reason ?? finishReason;
            const content = chunk.choices?.[0]?.delta?.content;
            if (typeof content === "string" && content) filter.push(content);
          });
        } else {
          // Not streaming, or a server that ignored `stream: true`.
          const body = (await res.json()) as ChatChunk;
          if (body.error) throw streamError(body.error);
          finishReason = body.choices?.[0]?.finish_reason;
          const content = body.choices?.[0]?.message?.content;
          if (typeof content === "string") filter.push(content);
        }
        const text = filter.finish();
        if (finishReason === "length") throw truncatedAnswer();
        return text;
      } catch (err) {
        throw classify(err, kind, req.signal);
      }
    },

    async listModels(): Promise<ModelOption[]> {
      try {
        return await listModels();
      } catch (err) {
        throw classify(err, kind);
      }
    },

    check() {
      return checkWith(kind, async () => {
        try {
          await listModels();
        } catch (err) {
          if (err instanceof HttpStatusError && err.status === 404) {
            throw new AiError(
              "BAD_RESPONSE",
              "Il server risponde, ma a questo indirizzo non c'è l'elenco dei modelli. Controlla l'indirizzo.",
            );
          }
          throw err;
        }
      });
    },
  };
}
