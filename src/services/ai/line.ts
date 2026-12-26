import { getSetting, setSetting } from "@/services/db/settings";
import { listAiAccounts } from "@/services/db/aiAccounts";
import { notifyAiConfigChanged } from "./configEvents";
import { aiErrorMessageForCode } from "./errors";
import type { AiAccount, AiTier } from "./types";

/** One step of a fallback line: which account to ask, and with which model. */
export interface AiLineStep {
  accountId: string;
  model: string;
}

export interface ResolvedLineStep extends AiLineStep {
  account: AiAccount;
}

/** The interactive line serves what the user clicks; the background line serves automatic jobs. */
export const LINE_SETTING_KEYS: Record<AiTier, string> = {
  interactive: "ai_line",
  background: "ai_background_line",
};

/** Reads a saved line, ignoring anything that is not a well-formed step. */
export function parseLine(raw: string | null | undefined): AiLineStep[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const steps: AiLineStep[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const { accountId, model } = item as Record<string, unknown>;
    if (typeof accountId !== "string" || !accountId) continue;
    steps.push({ accountId, model: typeof model === "string" ? model.trim() : "" });
  }
  return steps;
}

/** Drops steps whose account is gone and steps that repeat an earlier one. */
export function validateLine(steps: AiLineStep[], accountIds: Iterable<string>): AiLineStep[] {
  const known = new Set(accountIds);
  const seen = new Set<string>();
  return steps.filter((step) => {
    if (!known.has(step.accountId)) return false;
    const key = `${step.accountId}\u0000${step.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Why a line with no usable step cannot serve anything, as a sentence for the user. */
export async function emptyLineSentence(tier: AiTier): Promise<string> {
  // Automatic jobs use only the accounts the user put in their own line.
  if (tier === "background") return "Nessun account AI è abilitato per i lavori automatici.";
  let hasAccounts = false;
  try {
    hasAccounts = (await listAiAccounts()).length > 0;
  } catch {
    // unknown: the general sentence is still true
  }
  return hasAccounts
    ? "La linea di fallback è vuota: aggiungi un passo nelle impostazioni AI."
    : aiErrorMessageForCode("NOT_CONFIGURED");
}

export async function readLine(tier: AiTier): Promise<AiLineStep[]> {
  return (await resolveLine(tier)).map(({ accountId, model }) => ({ accountId, model }));
}

/** The line with each step's account attached, in order. */
export async function resolveLine(tier: AiTier): Promise<ResolvedLineStep[]> {
  const steps = parseLine(await getSetting(LINE_SETTING_KEYS[tier]));
  if (steps.length === 0) return [];
  const accounts = new Map((await listAiAccounts()).map((a) => [a.id, a]));
  return validateLine(steps, accounts.keys()).flatMap((step) => {
    const account = accounts.get(step.accountId);
    return account ? [{ ...step, account }] : [];
  });
}

export async function writeLine(tier: AiTier, steps: AiLineStep[]): Promise<void> {
  const accounts = await listAiAccounts();
  const clean = validateLine(
    steps.map((s) => ({ accountId: s.accountId, model: s.model.trim() })),
    accounts.map((a) => a.id),
  );
  await setSetting(LINE_SETTING_KEYS[tier], JSON.stringify(clean));
  notifyAiConfigChanged();
}

/** Takes an account out of both lines (used when the account is deleted). */
export async function removeAccountFromLines(accountId: string): Promise<void> {
  let changed = false;
  for (const tier of ["interactive", "background"] as const) {
    const key = LINE_SETTING_KEYS[tier];
    const steps = parseLine(await getSetting(key));
    const kept = steps.filter((s) => s.accountId !== accountId);
    if (kept.length !== steps.length) {
      await setSetting(key, JSON.stringify(kept));
      changed = true;
    }
  }
  if (changed) notifyAiConfigChanged();
}
