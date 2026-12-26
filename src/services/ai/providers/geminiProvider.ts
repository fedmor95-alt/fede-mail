import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import type { AiProviderClient, AiRequest, ModelOption } from "../types";
import { DEFAULT_MAX_TOKENS, REASONING_HEADROOM_TOKENS } from "../types";
import { AiError } from "../errors";
import { checkWith, classify, truncatedAnswer } from "./shared";

/** Finish reasons that mean the model declined, not that it finished. */
const REFUSAL_REASONS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"]);

interface GeminiChunk {
  text?: string;
  promptFeedback?: { blockReason?: unknown };
  candidates?: { finishReason?: unknown }[];
}

function isRefusal(chunk: GeminiChunk): boolean {
  if (chunk.promptFeedback?.blockReason) return true;
  const reason = chunk.candidates?.[0]?.finishReason;
  return reason !== undefined && REFUSAL_REASONS.has(String(reason));
}

function isTruncated(chunk: GeminiChunk): boolean {
  return String(chunk.candidates?.[0]?.finishReason) === "MAX_TOKENS";
}

export function createGeminiProvider(apiKey: string, modelId: string): AiProviderClient {
  const ai = new GoogleGenAI({ apiKey });

  return {
    async generate(req: AiRequest): Promise<string> {
      const params = {
        model: modelId,
        contents: req.messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        config: {
          systemInstruction: req.system,
          // Thinking tokens count against this cap too.
          maxOutputTokens: (req.maxTokens ?? DEFAULT_MAX_TOKENS) + REASONING_HEADROOM_TOKENS,
          // LOW is the only level every current model accepts.
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          abortSignal: req.signal,
          ...(req.json ? { responseMimeType: "application/json" } : {}),
        },
      };

      try {
        if (!req.onDelta) {
          const response: GeminiChunk = await ai.models.generateContent(params);
          req.onActivity?.();
          if (isRefusal(response)) throw new AiError("REFUSED");
          if (isTruncated(response)) throw truncatedAnswer();
          return response.text ?? "";
        }

        const stream = await ai.models.generateContentStream(params);
        let text = "";
        let refused = false;
        let truncated = false;
        for await (const chunk of stream as AsyncIterable<GeminiChunk>) {
          req.onActivity?.();
          if (isRefusal(chunk)) refused = true;
          if (isTruncated(chunk)) truncated = true;
          const delta = chunk.text;
          if (delta) {
            text += delta;
            req.onDelta(delta);
          }
        }
        if (refused) throw new AiError("REFUSED");
        if (truncated) throw truncatedAnswer();
        return text;
      } catch (err) {
        throw classify(err, "gemini", req.signal);
      }
    },

    async listModels(): Promise<ModelOption[]> {
      try {
        const models: ModelOption[] = [];
        const pager = await ai.models.list({ config: { pageSize: 100 } });
        for await (const m of pager) {
          if (!m.name || !m.supportedActions?.includes("generateContent")) continue;
          const id = m.name.replace(/^models\//, "");
          models.push({ id, label: m.displayName || id });
        }
        return models;
      } catch (err) {
        throw classify(err, "gemini");
      }
    },

    check() {
      return checkWith("gemini", () => ai.models.list({ config: { pageSize: 1 } }));
    },
  };
}
