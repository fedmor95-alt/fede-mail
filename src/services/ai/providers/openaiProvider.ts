import OpenAI from "openai";
import type { AiProviderClient, AiRequest, ModelOption } from "../types";
import { DEFAULT_MAX_TOKENS, PROVIDER_MODELS, REASONING_HEADROOM_TOKENS } from "../types";
import { AiError } from "../errors";
import { checkWith, classify, truncatedAnswer } from "./shared";

/** Ids the account can call but that do not write text. */
const NOT_CHAT = /embedding|whisper|tts|dall-e|image|audio|realtime|moderation|transcribe|sora|search|codex/i;

/** `json_object` is rejected unless the prompt itself mentions JSON. */
function mentionsJson(req: AiRequest): boolean {
  return /json/i.test(req.system) || req.messages.some((m) => /json/i.test(m.content));
}

/**
 * The curated models reason at medium effort when nothing is said; mail
 * chores are short and frequent, and low keeps them quick and cheap. A model
 * picked from the live list may not know the parameter: it is left out.
 */
function reasoningEffort(model: string): { reasoning_effort?: "low" } {
  return PROVIDER_MODELS.openai.some((m) => m.id === model) ? { reasoning_effort: "low" } : {};
}

export function createOpenAIProvider(apiKey: string, model: string): AiProviderClient {
  // No SDK retries: the fallback line is the retry.
  const client = new OpenAI({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 0 });

  return {
    async generate(req: AiRequest): Promise<string> {
      const body = {
        model,
        // `max_tokens` is deprecated and rejected by reasoning models
        max_completion_tokens: (req.maxTokens ?? DEFAULT_MAX_TOKENS) + REASONING_HEADROOM_TOKENS,
        ...reasoningEffort(model),
        messages: [
          { role: "system" as const, content: req.system },
          ...req.messages.map((m) => ({ role: m.role, content: m.content })),
        ],
        ...(req.json && mentionsJson(req) ? { response_format: { type: "json_object" as const } } : {}),
      };

      try {
        if (!req.onDelta) {
          const response = await client.chat.completions.create(body, { signal: req.signal });
          req.onActivity?.();
          const choice = response.choices[0];
          if (choice?.message?.refusal || choice?.finish_reason === "content_filter") {
            throw new AiError("REFUSED");
          }
          if (choice?.finish_reason === "length") throw truncatedAnswer();
          return choice?.message?.content ?? "";
        }

        const stream = await client.chat.completions.create(
          { ...body, stream: true },
          { signal: req.signal },
        );
        let text = "";
        let refused = false;
        let truncated = false;
        for await (const chunk of stream) {
          req.onActivity?.();
          const choice = chunk.choices[0];
          if (!choice) continue;
          if (choice.delta?.refusal || choice.finish_reason === "content_filter") refused = true;
          if (choice.finish_reason === "length") truncated = true;
          const delta = choice.delta?.content;
          if (delta) {
            text += delta;
            req.onDelta(delta);
          }
        }
        if (refused) throw new AiError("REFUSED");
        if (truncated) throw truncatedAnswer();
        return text;
      } catch (err) {
        throw classify(err, "openai", req.signal);
      }
    },

    async listModels(): Promise<ModelOption[]> {
      try {
        const models: ModelOption[] = [];
        for await (const m of client.models.list()) {
          if (!NOT_CHAT.test(m.id)) models.push({ id: m.id, label: m.id });
        }
        return models.sort((a, b) => a.id.localeCompare(b.id));
      } catch (err) {
        throw classify(err, "openai");
      }
    },

    check() {
      return checkWith("openai", () => client.models.list());
    },
  };
}
