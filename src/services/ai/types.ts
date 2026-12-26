import type { AiError } from "./errors";

export type AiAccountKind = "claude" | "openai" | "gemini" | "ollama" | "openai_compatible" | "chatgpt" | "claude_code";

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

/**
 * An account as the settings page holds it: everything but the secret, so no
 * key stays in the page's memory.
 */
export interface AiAccountInfo extends Omit<AiAccount, "secret"> {
  /** A key (or a sign-in) is stored and can be read. */
  hasSecret: boolean;
  /** Changes whenever the kind, the address or the stored secret change; reveals none of them. */
  revision: string;
}

export interface AiMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AiRequest {
  system: string;
  messages: AiMessage[];
  /** Answer budget; providers add reasoning headroom themselves. */
  maxTokens?: number;
  signal?: AbortSignal;
  /** When present the provider streams and calls it with each piece of text. */
  onDelta?: (text: string) => void;
  /** The caller expects a JSON document (providers may use a JSON mode when they have one). */
  json?: boolean;
  /**
   * Called on any sign of life from the server (response started, reasoning
   * or text arriving). The router uses it for its no-answer timeout, so a
   * model that thinks for a while before writing is not cut off.
   */
  onActivity?: () => void;
}

export interface ModelOption {
  id: string;
  label: string;
}

export interface AiProviderClient {
  /** Full text; calls `onDelta` while streaming. */
  generate(req: AiRequest): Promise<string>;
  /** Live list from the provider, [] if unsupported. */
  listModels(): Promise<ModelOption[]>;
  /** Cheap (lists models): does not spend tokens. */
  check(): Promise<{ ok: true } | { ok: false; error: AiError }>;
}

export type AiTier = "interactive" | "background";

/** Kinds served by a machine the user runs: small context, free-form model names. */
export function isLocalKind(kind: AiAccountKind): boolean {
  return kind === "ollama" || kind === "openai_compatible";
}

const CLAUDE_MODELS: ModelOption[] = [
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (veloce, economico)" },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6 (equilibrato)" },
  { id: "claude-opus-5-6", label: "Claude Opus 5.6 (il più capace)" },
];

/** Empty where the kind has no fixed catalogue (the user's server, or the account's own list). */
export const DEFAULT_MODELS: Record<AiAccountKind, string> = {
  claude: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  gemini: "gemini-3.8-flash",
  ollama: "llama3.2",
  openai_compatible: "",
  chatgpt: "",
  claude_code: "claude-haiku-5-5",
};

/** The cheap model of each kind, for automatic jobs. */
export const BACKGROUND_MODELS: Record<AiAccountKind, string> = {
  claude: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  gemini: "gemini-3.5-flash-lite",
  ollama: "llama3.2",
  openai_compatible: "",
  chatgpt: "",
  claude_code: "claude-haiku-5-5",
};

export const PROVIDER_MODELS: Record<AiAccountKind, ModelOption[]> = {
  claude: CLAUDE_MODELS,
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
  ollama: [],
  openai_compatible: [],
  chatgpt: [],
  claude_code: CLAUDE_MODELS,
};

/** The name to show for a model: the curated one without its remark, or the id as it is. */
export function modelName(id: string): string {
  for (const options of Object.values(PROVIDER_MODELS)) {
    const known = options.find((m) => m.id === id);
    if (known) return known.label.replace(/\s*\([^)]*\)$/, "");
  }
  return id;
}

/**
 * The model to use for a saved id that comes from OLD settings: the saved one
 * while the curated list still offers it, otherwise the default. Kinds
 * without a curated list keep whatever was typed. Never use it for the steps
 * of a line: there the user may have picked a model from the live list.
 */
export function resolveModel(kind: AiAccountKind, saved: string | null | undefined): string {
  const curated = PROVIDER_MODELS[kind];
  if (curated.length === 0) return saved?.trim() || DEFAULT_MODELS[kind];
  if (saved && curated.some((m) => m.id === saved)) return saved;
  return DEFAULT_MODELS[kind];
}

/** Answer budget when the caller gives none. */
export const DEFAULT_MAX_TOKENS = 1024;

/**
 * Current models reason before answering, and the reasoning is billed against
 * the same output cap as the answer: leave room for it so the answer is not
 * cut short.
 */
export const REASONING_HEADROOM_TOKENS = 4096;
