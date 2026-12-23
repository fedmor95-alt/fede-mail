import { AiError, type AiErrorCode } from "../errors";
import type { AiAccount, AiAccountKind, AiProviderClient } from "../types";

/** Builds the client that talks to `account` with `model`. */
export type AiProviderFactory = (account: AiAccount, model: string) => Promise<AiProviderClient>;

interface Registration {
  factory: AiProviderFactory;
  requiresSecret: boolean;
  requiresBaseUrl: boolean;
}

const registrations = new Map<AiAccountKind, Registration>();

/**
 * Makes a kind usable. The built-in kinds are registered below; `chatgpt` is
 * registered by its own unit. An account whose kind has no factory is
 * skipped by the router as NOT_CONFIGURED.
 */
export function registerAiProvider(
  kind: AiAccountKind,
  factory: AiProviderFactory,
  opts: { requiresSecret?: boolean; requiresBaseUrl?: boolean } = {},
): void {
  registrations.set(kind, {
    factory,
    requiresSecret: opts.requiresSecret ?? true,
    requiresBaseUrl: opts.requiresBaseUrl ?? false,
  });
}

export function hasAiProvider(kind: AiAccountKind): boolean {
  return registrations.has(kind);
}

/** Why an account cannot be used at all (before any network call), or null. */
export function accountProblem(account: AiAccount): AiErrorCode | null {
  const registration = registrations.get(account.kind);
  if (!registration) return "NOT_CONFIGURED";
  if (registration.requiresSecret && !account.secret) return "NOT_CONFIGURED";
  if (registration.requiresBaseUrl && !account.baseUrl) return "NOT_CONFIGURED";
  return null;
}

export async function createProviderClient(account: AiAccount, model: string): Promise<AiProviderClient> {
  const registration = registrations.get(account.kind);
  if (!registration || accountProblem(account)) throw new AiError("NOT_CONFIGURED");
  return registration.factory(account, model);
}

export const OLLAMA_DEFAULT_URL = "http://localhost:11434";

// The provider SDKs (Anthropic, OpenAI, Google) weigh several hundred KB and
// most sessions never touch AI: each one is loaded only when first used.
registerAiProvider("claude", async (account, model) => {
  const { createClaudeProvider } = await import("./claudeProvider");
  return createClaudeProvider(account.secret ?? "", model);
});

registerAiProvider("openai", async (account, model) => {
  const { createOpenAIProvider } = await import("./openaiProvider");
  return createOpenAIProvider(account.secret ?? "", model);
});

registerAiProvider("gemini", async (account, model) => {
  const { createGeminiProvider } = await import("./geminiProvider");
  return createGeminiProvider(account.secret ?? "", model);
});

registerAiProvider(
  "ollama",
  async (account, model) => {
    const { createOpenAiCompatibleProvider } = await import("./openaiCompatibleProvider");
    return createOpenAiCompatibleProvider({
      kind: "ollama",
      baseUrl: account.baseUrl || OLLAMA_DEFAULT_URL,
      apiKey: account.secret,
      model,
    });
  },
  { requiresSecret: false },
);

registerAiProvider(
  "openai_compatible",
  async (account, model) => {
    const { createOpenAiCompatibleProvider } = await import("./openaiCompatibleProvider");
    return createOpenAiCompatibleProvider({
      kind: "openai_compatible",
      baseUrl: account.baseUrl ?? "",
      apiKey: account.secret,
      model,
    });
  },
  { requiresSecret: false, requiresBaseUrl: true },
);
