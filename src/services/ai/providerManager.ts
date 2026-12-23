import { onAiConfigChanged } from "./configEvents";
import { textMark } from "./mark";
import { createProviderClient } from "./providers/registry";
import type { AiAccount, AiProviderClient } from "./types";

interface CachedClient {
  /** A mark of what the client was built with: a changed key or address means a new client. */
  signature: string;
  client: Promise<AiProviderClient>;
}

/** One client per account and model, built on first use. */
const clients = new Map<string, CachedClient>();

export function getProviderClient(account: AiAccount, model: string): Promise<AiProviderClient> {
  const key = `${account.id}\u0000${model}`;
  // Other windows edit accounts too, and their change notice does not reach
  // this one: comparing what the client was built with catches that.
  const signature = textMark(JSON.stringify([account.kind, account.baseUrl, account.secret, account.meta]));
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
