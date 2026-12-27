import { chatGptCredentialMark } from "../chatgpt/credentials";
import { AiError, type AiErrorCode } from "../errors";
import type { AiAccount, AiAccountKind, AiProviderClient } from "../types";

/** Builds the client that talks to `account` with `model`. */
export type AiProviderFactory = (account: AiAccount, model: string) => Promise<AiProviderClient>;

interface Registration {
  factory: AiProviderFactory;
  requiresSecret: boolean;
  requiresBaseUrl: boolean;
  credentialMark?: (account: AiAccount) => string | null;
}

const registrations = new Map<AiAccountKind, Registration>();

/**
 * Makes a kind usable. The built-in kinds are registered below. An account
 * whose kind has no factory is skipped by the router as NOT_CONFIGURED.
 *
 * `credentialMark` is for a kind whose secret changes by itself (tokens that
 * are renewed): it returns what stays the same from one renewal to the next,
 * so that a renewal is not taken for a change of configuration, and null
 * when the secret holds no credentials the kind can use.
 */
export function registerAiProvider(
  kind: AiAccountKind,
  factory: AiProviderFactory,
  opts: {
    requiresSecret?: boolean;
    requiresBaseUrl?: boolean;
    credentialMark?: (account: AiAccount) => string | null;
  } = {},
): void {
  registrations.set(kind, {
    factory,
    requiresSecret: opts.requiresSecret ?? true,
    requiresBaseUrl: opts.requiresBaseUrl ?? false,
    credentialMark: opts.credentialMark,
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
  // A kind that reads its own credentials also says when there are none it can use.
  if (registration.credentialMark && registration.credentialMark(account) === null) return "NOT_CONFIGURED";
  return null;
}

/**
 * What identifies the credentials an account is used with, for noticing that
 * they were changed: the secret itself, unless the kind says otherwise.
 */
export function accountCredentialMark(account: AiAccount): string | null {
  const custom = registrations.get(account.kind)?.credentialMark;
  return custom ? custom(account) : account.secret;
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

// The Claude plan, through the Claude Code program installed on this
// computer: the sign-in is the program's own, nothing is stored here.
registerAiProvider(
  "claude_code",
  async (_account, model) => {
    const { createClaudeCodeProvider } = await import("./claudeCodeProvider");
    return createClaudeCodeProvider(model);
  },
  { requiresSecret: false },
);

// The ChatGPT plan, through Sign in with ChatGPT: the secret holds OAuth
// tokens, which the provider reads (and renews) by account id at every call.
registerAiProvider(
  "chatgpt",
  async (account, model) => {
    const { createChatGptProvider } = await import("../chatgpt/provider");
    return createChatGptProvider({ accountId: account.id, model });
  },
  { credentialMark: chatGptCredentialMark },
);
