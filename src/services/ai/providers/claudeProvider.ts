import Anthropic from "@anthropic-ai/sdk";
import type { AiProviderClient, AiCompletionRequest } from "../types";
import { REASONING_HEADROOM_TOKENS } from "../types";
import { AiError } from "../errors";
import { createProviderFactory } from "../providerFactory";

const factory = createProviderFactory(
  (apiKey) => new Anthropic({ apiKey, dangerouslyAllowBrowser: true }),
);

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Opus and Sonnet can hand a declined request to another model; Haiku cannot. */
function supportsServerFallback(model: string): boolean {
  return model.startsWith("claude-opus-") || model.startsWith("claude-sonnet-");
}

export function createClaudeProvider(apiKey: string, model: string): AiProviderClient {
  const client = factory.getClient(apiKey);

  return {
    async complete(req: AiCompletionRequest): Promise<string> {
      const response = await client.beta.messages.create({
        model,
        // Thinking is on by default on current models and shares this cap
        // with the answer.
        max_tokens: (req.maxTokens ?? 1024) + REASONING_HEADROOM_TOKENS,
        // Mail chores (summaries, replies, labels) are short and frequent:
        // low effort keeps them quick and cheap.
        output_config: { effort: "low" },
        system: req.systemPrompt,
        messages: [{ role: "user", content: req.userContent }],
        ...(supportsServerFallback(model)
          ? { betas: [FALLBACK_BETA], fallbacks: "default" as const }
          : {}),
      });

      if (response.stop_reason === "refusal") {
        throw new AiError("REFUSED", "Il modello ha rifiutato la richiesta");
      }

      return response.content
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join("");
    },

    async testConnection(): Promise<boolean> {
      try {
        await client.messages.create({
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: "Say hi" }],
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function clearClaudeProvider(): void {
  factory.clear();
}
