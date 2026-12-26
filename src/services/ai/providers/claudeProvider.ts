import Anthropic from "@anthropic-ai/sdk";
import type { AiProviderClient, AiRequest, ModelOption } from "../types";
import { DEFAULT_MAX_TOKENS, REASONING_HEADROOM_TOKENS } from "../types";
import { AiError } from "../errors";
import { checkWith, classify, truncatedAnswer } from "./shared";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Opus and Sonnet can hand a declined request to another model; Haiku cannot. */
function supportsServerFallback(model: string): boolean {
  return model.startsWith("claude-opus-") || model.startsWith("claude-sonnet-");
}

export function createClaudeProvider(apiKey: string, model: string): AiProviderClient {
  // No SDK retries: the fallback line is the retry, and a silent retry would
  // delay the move to the next account.
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 0 });

  return {
    async generate(req: AiRequest): Promise<string> {
      try {
        const stream = client.beta.messages.stream(
          {
            model,
            // Thinking is on by default on current models and shares this cap
            // with the answer.
            max_tokens: (req.maxTokens ?? DEFAULT_MAX_TOKENS) + REASONING_HEADROOM_TOKENS,
            // Mail chores (summaries, replies, labels) are short and frequent:
            // low effort keeps them quick and cheap.
            output_config: { effort: "low" },
            system: req.system,
            messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
            ...(supportsServerFallback(model)
              ? { betas: [FALLBACK_BETA], fallbacks: "default" as const }
              : {}),
          },
          { signal: req.signal },
        );
        stream.on("streamEvent", () => req.onActivity?.());
        stream.on("text", (delta) => req.onDelta?.(delta));

        const message = await stream.finalMessage();
        // A refusal can arrive after some text was streamed: the caller must
        // discard it (the router does, through onRestart).
        if (message.stop_reason === "refusal") throw new AiError("REFUSED");
        if (message.stop_reason === "max_tokens" || message.stop_reason === "model_context_window_exceeded") {
          throw truncatedAnswer();
        }

        return message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      } catch (err) {
        throw classify(err, "claude", req.signal);
      }
    },

    async listModels(): Promise<ModelOption[]> {
      try {
        const models: ModelOption[] = [];
        for await (const m of client.models.list({ limit: 100 })) {
          if (m.lifecycle === "retired") continue;
          models.push({ id: m.id, label: m.display_name || m.id });
        }
        return models;
      } catch (err) {
        throw classify(err, "claude");
      }
    },

    check() {
      return checkWith("claude", () => client.models.list({ limit: 1 }));
    },
  };
}
