import { getProviderClient } from "@/services/ai/providerManager";
import { accountProblem } from "@/services/ai/providers/registry";
import { DEFAULT_MODELS, PROVIDER_MODELS, type AiAccountInfo, type AiAccountKind, type ModelOption } from "@/services/ai/types";
import { getAiAccount } from "@/services/db/aiAccounts";

/** The curated models of the account's kind, before anything is asked of the provider. */
export function curatedModelOptions(account: { kind: AiAccountKind }): ModelOption[] {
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
  /** The account's revision the list was asked with (it holds no key or address). */
  revision: string;
  options: Promise<ModelOption[]>;
  /** What the provider itself listed, once it has answered with at least one model. */
  listed?: ModelOption[];
}

const cache = new Map<string, Cached>();

/**
 * The provider's own model list merged with the curated one. Asked once per
 * account and kept in memory until the account's key or address changes; a
 * failed request is not kept, so the next look tries again. The account is
 * read here, by id: its key is in memory only while the list is asked for.
 */
export function loadModelOptions(account: Pick<AiAccountInfo, "id" | "kind" | "revision">): Promise<ModelOption[]> {
  const cached = cache.get(account.id);
  if (cached && cached.revision === account.revision) return cached.options;

  const curated = curatedModelOptions(account);
  const entry = { revision: account.revision } as Cached;
  entry.options = (async () => {
    try {
      const full = await getAiAccount(account.id);
      if (!full || accountProblem(full)) return curated;
      const client = await getProviderClient(full, DEFAULT_MODELS[full.kind]);
      const live = (await client.listModels()).filter((model) => model.id);
      if (live.length > 0) entry.listed = live;
      return mergeModelOptions(curated, live);
    } catch {
      if (cache.get(account.id) === entry) cache.delete(account.id);
      return curated;
    }
  })();
  cache.set(account.id, entry);
  return entry.options;
}

/**
 * The models the provider listed for the account as it is now, when it has
 * already been asked and has answered; null otherwise. Nothing is asked here.
 */
export function knownModelOptions(account: Pick<AiAccountInfo, "id" | "revision">): ModelOption[] | null {
  const cached = cache.get(account.id);
  return cached && cached.revision === account.revision ? (cached.listed ?? null) : null;
}

export function clearModelOptionsCache(): void {
  cache.clear();
}
