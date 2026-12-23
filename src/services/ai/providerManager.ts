import { getSetting, getSecureSetting } from "@/services/db/settings";
import { onAiConfigChanged } from "./configEvents";
import { AiError } from "./errors";
import { createProviderClient } from "./providers/registry";
import type { AiAccount, AiProviderClient } from "./types";
import { resolveModel } from "./types";

interface CachedClient {
  /** What the client was built with: a changed key or address means a new client. */
  signature: string;
  client: Promise<AiProviderClient>;
}

/** One client per account and model, built on first use. */
const clients = new Map<string, CachedClient>();

export function getProviderClient(account: AiAccount, model: string): Promise<AiProviderClient> {
  const key = `${account.id}\u0000${model}`;
  // Other windows edit accounts too, and their change notice does not reach
  // this one: comparing what the client was built with catches that.
  const signature = JSON.stringify([account.kind, account.baseUrl, account.secret, account.meta]);
  const cached = clients.get(key);
  if (cached && cached.signature === signature) return cached.client;

  const client = createProviderClient(account, model);
  const entry: CachedClient = { signature, client };
  clients.set(key, entry);
  client.catch(() => {
    if (clients.get(key) === entry) clients.delete(key);
  });
  return client;
}

/** Forget every built client (they hold the key they were created with). */
export function clearProviderClients(): void {
  clients.clear();
}

onAiConfigChanged(clearProviderClients);

// ---------------------------------------------------------------------------
// Transitional: the single-provider settings, served through the new provider
// layer until the features move to the router.
// ---------------------------------------------------------------------------

type LegacyProvider = "claude" | "openai" | "gemini" | "ollama";

export interface LegacyCompletionRequest {
  systemPrompt: string;
  userContent: string;
  maxTokens?: number;
}

export interface LegacyProviderClient {
  complete(req: LegacyCompletionRequest): Promise<string>;
  testConnection(): Promise<boolean>;
}

export async function getActiveProviderName(): Promise<LegacyProvider> {
  const setting = await getSetting("ai_provider");
  if (setting === "openai" || setting === "gemini" || setting === "ollama") return setting;
  return "claude";
}

async function legacyAccount(name: LegacyProvider): Promise<{ account: AiAccount; model: string }> {
  const base = { id: `legacy-${name}`, kind: name, label: name, meta: {}, createdAt: 0 };
  if (name === "ollama") {
    return {
      account: { ...base, baseUrl: (await getSetting("ollama_server_url")) ?? "http://localhost:11434", secret: null },
      model: (await getSetting("ollama_model")) ?? "llama3.2",
    };
  }
  return {
    account: { ...base, baseUrl: null, secret: await getSecureSetting(`${name}_api_key`) },
    model: resolveModel(name, await getSetting(`${name}_model`)),
  };
}

export async function getActiveProvider(): Promise<LegacyProviderClient> {
  const { account, model } = await legacyAccount(await getActiveProviderName());
  if (account.kind !== "ollama" && !account.secret) throw new AiError("NOT_CONFIGURED");
  const client = await getProviderClient(account, model);
  return {
    complete: (req) =>
      client.generate({
        system: req.systemPrompt,
        messages: [{ role: "user", content: req.userContent }],
        maxTokens: req.maxTokens,
      }),
    testConnection: async () => (await client.check()).ok,
  };
}

export async function isAiAvailable(): Promise<boolean> {
  try {
    if ((await getSetting("ai_enabled")) === "false") return false;
    const name = await getActiveProviderName();
    if (name === "ollama") return !!(await getSetting("ollama_server_url"));
    return !!(await getSecureSetting(`${name}_api_key`));
  } catch {
    return false;
  }
}
