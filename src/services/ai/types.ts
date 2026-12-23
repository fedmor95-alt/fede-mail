export type AiProvider = "claude" | "openai" | "gemini" | "ollama" | "copilot";

export type AiAccountKind = "claude" | "openai" | "gemini" | "ollama" | "openai_compatible" | "chatgpt";

/** Free-form settings of an account; each kind reads the keys it knows. */
export interface AiAccountMeta {
  /** Overrides the input budget (characters) the router gives to this account. */
  maxInputChars?: number;
  [key: string]: unknown;
}

export interface AiAccount {
  id: string;
  kind: AiAccountKind;
  label: string;
  baseUrl: string | null;
  /** Decrypted: an API key, or a JSON document with OAuth tokens for `chatgpt`. */
  secret: string | null;
  meta: AiAccountMeta;
  /** Milliseconds since the epoch. */
  createdAt: number;
}

export interface AiCompletionRequest {
  systemPrompt: string;
  userContent: string;
  maxTokens?: number;
}

export interface AiProviderClient {
  complete(req: AiCompletionRequest): Promise<string>;
  testConnection(): Promise<boolean>;
}

export const DEFAULT_MODELS: Record<AiProvider, string> = {
  claude: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  gemini: "gemini-3.8-flash",
  ollama: "llama3.2",
  copilot: "openai/gpt-4o-mini",
};

export interface ModelOption {
  id: string;
  label: string;
}

export const PROVIDER_MODELS: Record<Exclude<AiProvider, "ollama">, ModelOption[]> = {
  claude: [
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (veloce, economico)" },
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6 (equilibrato)" },
    { id: "claude-opus-5-6", label: "Claude Opus 5.6 (il più capace)" },
  ],
  openai: [
    { id: "gpt-6-luna", label: "GPT-6 Luna (veloce, economico)" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol (equilibrato)" },
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra (il più capace)" },
  ],
  gemini: [
    { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite (economico)" },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
    { id: "gemini-helium", label: "Gemini Helium (equilibrato)" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon (il più capace)" },
  ],
  copilot: [
    { id: "openai/gpt-4o-mini", label: "GPT-4o Mini (Low)" },
    { id: "openai/gpt-4.1-nano", label: "GPT-4.1 Nano (Low)" },
    { id: "openai/gpt-4.1-mini", label: "GPT-4.1 Mini (High)" },
    { id: "openai/gpt-4o", label: "GPT-4o (High)" },
    { id: "openai/gpt-4.1", label: "GPT-4.1 (High)" },
  ],
};

export const MODEL_SETTINGS: Record<Exclude<AiProvider, "ollama">, string> = {
  claude: "claude_model",
  openai: "openai_model",
  gemini: "gemini_model",
  copilot: "copilot_model",
};

/**
 * The model to use for a provider: the saved one while it is still offered,
 * otherwise the default. Providers retire model ids, and a retired id saved
 * in the settings would make every AI call fail.
 */
export function resolveModel(provider: Exclude<AiProvider, "ollama">, saved: string | null | undefined): string {
  if (saved && PROVIDER_MODELS[provider].some((m) => m.id === saved)) return saved;
  return DEFAULT_MODELS[provider];
}

/**
 * Current models reason before answering, and the reasoning is billed against
 * the same output cap as the answer: leave room for it so the answer is not
 * cut short.
 */
export const REASONING_HEADROOM_TOKENS = 4096;
