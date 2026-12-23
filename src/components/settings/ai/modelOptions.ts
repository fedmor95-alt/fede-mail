import { getProviderClient } from "@/services/ai/providerManager";
import { accountProblem } from "@/services/ai/providers/registry";
import { DEFAULT_MODELS, PROVIDER_MODELS, type AiAccount, type ModelOption } from "@/services/ai/types";

/** The curated models of the account's kind, before anything is asked of the provider. */
export function curatedModelOptions(account: AiAccount): ModelOption[] {
  return PROVIDER_MODELS[account.kind];
}

/** Curated models first (they carry a description), then what only the provider lists. */
export function mergeModelOptions(curated: ModelOption[], live: ModelOption[]): ModelOption[] {
  const merged = [...curated];
  const seen = new Set(curated.map((m) => m.id));
  for (const model of live) {
    if (!model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    merged.push(model);
  }
  return merged;
}

/** The options to show for a step: the merged list, plus the saved model when the list lacks it. */
export function optionsWithCurrent(options: ModelOption[], current: string): ModelOption[] {
  if (!current || options.some((m) => m.id === current)) return options;
  return [...options, { id: current, label: current }];
}

interface Cached {
  signature: string;
  options: Promise<ModelOption[]>;
}

const cache = new Map<string, Cached>();

function signatureOf(account: AiAccount): string {
  return JSON.stringify([account.kind, account.baseUrl, account.secret]);
}

/**
 * The provider's own model list merged with the curated one. Asked once per
 * account and kept in memory until the account's key or address changes; a
 * failed request is not kept, so the next look tries again.
 */
export function loadModelOptions(account: AiAccount): Promise<ModelOption[]> {
  const signature = signatureOf(account);
  const cached = cache.get(account.id);
  if (cached && cached.signature === signature) return cached.options;

  const curated = curatedModelOptions(account);
  const entry = { signature } as Cached;
  entry.options = (async () => {
    if (accountProblem(account)) return curated;
    try {
      const client = await getProviderClient(account, DEFAULT_MODELS[account.kind]);
      return mergeModelOptions(curated, await client.listModels());
    } catch {
      if (cache.get(account.id) === entry) cache.delete(account.id);
      return curated;
    }
  })();
  cache.set(account.id, entry);
  return entry.options;
}

export function clearModelOptionsCache(): void {
  cache.clear();
}
