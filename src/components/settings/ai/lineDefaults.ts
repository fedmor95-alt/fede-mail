import { readLine, writeLine, type AiLineStep } from "@/services/ai/line";
import {
  BACKGROUND_MODELS,
  DEFAULT_MODELS,
  PROVIDER_MODELS,
  type AiAccountInfo,
  type AiAccountKind,
  type AiTier,
  type ModelOption,
} from "@/services/ai/types";
import { getAiAccountKind } from "./accountKinds";
import { loadModelOptions } from "./modelOptions";

type AccountRef = { id: string; kind: AiAccountKind };

/** The model a kind starts with on a line: the capable default, or the cheap one for automatic jobs. */
export function defaultModelFor(account: { kind: AiAccountKind }, tier: AiTier): string {
  return tier === "background" ? BACKGROUND_MODELS[account.kind] : DEFAULT_MODELS[account.kind];
}

/**
 * The model a new account starts with. A kind may say it itself. Otherwise
 * it is the kind's default; where the model is typed by hand, or the kind
 * has no default at all, the account is asked what it has: the default if
 * it is there, otherwise the first model it lists. Empty when nothing is
 * known.
 */
export async function startingModelFor(account: AiAccountInfo, tier: AiTier): Promise<string> {
  const def = getAiAccountKind(account.kind);
  if (def?.startingModel) return def.startingModel(account, tier);

  const fallback = defaultModelFor(account, tier);
  if (fallback && !def?.freeTextModel) return fallback;

  const live = await loadModelOptions(account);
  if (live.length === 0 || (fallback && live.some((m) => m.id === fallback))) return fallback;
  return live[0]?.id ?? fallback;
}

/**
 * Puts a new account at the end of the lines its kind joins by itself.
 * Returns false when no model could be chosen: the user then picks one.
 */
export async function addAccountToLines(account: AiAccountInfo): Promise<boolean> {
  const def = getAiAccountKind(account.kind);
  const tiers: AiTier[] = def?.joinsBackgroundLine === false ? ["interactive"] : ["interactive", "background"];
  let added = false;

  for (const tier of tiers) {
    const model = await startingModelFor(account, tier);
    if (!model) continue;
    const steps = await readLine(tier);
    if (steps.some((s) => s.accountId === account.id)) continue;
    await writeLine(tier, [...steps, { accountId: account.id, model }]);
    added = true;
  }
  return added;
}

function isUsed(steps: AiLineStep[], accountId: string, model: string): boolean {
  return steps.some((s) => s.accountId === accountId && s.model === model);
}

/**
 * A model of the account that no step of the line uses yet: its default,
 * then the other curated ones, then the ones the provider listed (`listed`,
 * when it has been asked). Without that list the last resort is no model
 * ("" — the user picks one); with it, nothing else exists to propose. Null
 * when everything is taken. `exceptIndex` leaves one step out of the count
 * (the one being changed).
 */
export function freeModelFor(
  account: AccountRef,
  steps: AiLineStep[],
  tier: AiTier,
  exceptIndex?: number,
  listed?: readonly ModelOption[] | null,
): string | null {
  const others = exceptIndex === undefined ? steps : steps.filter((_, i) => i !== exceptIndex);
  const curated = PROVIDER_MODELS[account.kind].map((m) => m.id);
  const live = listed?.map((m) => m.id) ?? [];
  const fallback = defaultModelFor(account, tier);
  // A kind without curated models has only a guessed default: once the
  // server has said what it has, the guess counts only if it is among them.
  const first = live.length > 0 && curated.length === 0 && !live.includes(fallback) ? [] : [fallback];
  const candidates = [...first, ...curated, ...live, ...(live.length > 0 ? [] : [""])];
  return candidates.find((model) => !isUsed(others, account.id, model)) ?? null;
}

/**
 * The step "add step" proposes: an account not yet on the line with its
 * default model, otherwise another model of an account already there (the
 * same account and model twice would be pointless). Null when nothing is
 * left. `listedFor` gives the models a provider is already known to have.
 */
export function nextStep<A extends AccountRef>(
  accounts: A[],
  steps: AiLineStep[],
  tier: AiTier,
  listedFor?: (account: A) => readonly ModelOption[] | null,
): AiLineStep | null {
  const onLine = new Set(steps.map((s) => s.accountId));
  // Accounts on a personal plan are proposed for automatic jobs only after every other one.
  const joins = (a: A) => tier !== "background" || getAiAccountKind(a.kind)?.joinsBackgroundLine !== false;
  const ordered = [
    ...accounts.filter((a) => !onLine.has(a.id) && joins(a)),
    ...accounts.filter((a) => !onLine.has(a.id) && !joins(a)),
    ...accounts.filter((a) => onLine.has(a.id)),
  ];

  for (const account of ordered) {
    const model = freeModelFor(account, steps, tier, undefined, listedFor?.(account));

    if (model !== null) return { accountId: account.id, model };
  }
  return null;
}
