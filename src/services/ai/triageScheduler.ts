import { useAccountStore } from "@/stores/accountStore";
import { isAiFeatureUsable, onAiFeaturesChanged } from "./features";
import { isTriageWanted, runTriage, type TriageRunResult } from "./triage";

/**
 * Runs the background triage after mail arrives. It listens to the window
 * event every sync ends with (`velo-sync-done`, Gmail and IMAP alike), not
 * to the sync manager, whose status callback has room for one listener only.
 * The same event also follows archiving, snoozing and the like, so requests
 * are gathered: a run starts a few seconds after the last one, never while
 * another is going, and not too soon after the previous one.
 */

/** Quiet time after the last sync event before a run starts. */
export const TRIAGE_DEBOUNCE_MS = 5_000;
/** A steady stream of events cannot put a run off for longer than this. */
export const TRIAGE_MAX_WAIT_MS = 30_000;
/** The first run after the app starts. */
export const TRIAGE_STARTUP_DELAY_MS = 20_000;
/** The least time between the end of a run and the start of the next. */
export const TRIAGE_MIN_GAP_MS = 30_000;
/** When threads are still waiting, the next run comes by itself after this. */
export const TRIAGE_BACKLOG_DELAY_MS = 60_000;
/** After a failed run (or the day's limit) the model is left alone for this long. */
export const TRIAGE_FAILURE_PAUSE_MS = 10 * 60_000;

let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
/** A sync ended while a run was going. */
let askedAgain = false;
/** No run starts before this time. */
let notBefore = 0;
/** When the oldest request still waiting was made. */
let waitingSince: number | null = null;
let stopFeatures: (() => void) | null = null;

function imapAccounts() {
  return useAccountStore.getState().accounts.filter((a) => a.isActive && a.provider === "imap");
}

/**
 * Categories by rule for IMAP accounts, BEFORE the triage. Gmail accounts
 * get theirs inside their own sync; IMAP mail has no sync-time hook, and
 * the triage leaves out Promotions and Social only for threads that have a
 * category: without this step every new IMAP promotion would be sent to the
 * model first and recognised afterwards. No model is asked here, so it does
 * not depend on the AI categories switch.
 */
async function categorizeImapByRules(): Promise<void> {
  const accounts = imapAccounts();
  if (accounts.length === 0) return;
  if (!(await isTriageWanted()) && !(await isAiFeatureUsable("auto_categorize"))) return;
  const { backfillUncategorizedThreads } = await import("@/services/categorization/backfillService");
  for (const account of accounts) await backfillUncategorizedThreads(account.id);
}

/**
 * AI categories for IMAP accounts, after the triage: the model refines the
 * category the rules gave, and is asked about each thread once.
 */
async function categorizeImapByModel(): Promise<void> {
  const accounts = imapAccounts();
  if (accounts.length === 0) return;
  if (!(await isAiFeatureUsable("auto_categorize"))) return;
  const { categorizeNewThreads } = await import("./categorizationManager");
  for (const account of accounts) await categorizeNewThreads(account.id);
}

async function runNow(): Promise<void> {
  timer = null;
  waitingSince = null;
  if (!started) return;
  running = true;
  askedAgain = false;
  try {
    await categorizeImapByRules();
  } catch (err) {
    console.error("[triage] IMAP rule categorization failed:", err instanceof Error ? err.name : "error");
  }
  let result: TriageRunResult | null = null;
  try {
    result = await runTriage();
  } catch (err) {
    console.error("[triage] run failed:", err instanceof Error ? err.name : "error");
  }
  try {
    await categorizeImapByModel();
  } catch (err) {
    console.error("[triage] IMAP categorization failed:", err instanceof Error ? err.name : "error");
  }
  running = false;
  if (!started) return;

  const failed = result === null || result.status === "failed" || result.status === "no_budget";
  notBefore = Date.now() + (failed ? TRIAGE_FAILURE_PAUSE_MS : TRIAGE_MIN_GAP_MS);
  if (askedAgain) request(TRIAGE_DEBOUNCE_MS);
  else if (result?.status === "done" && result.more) request(TRIAGE_BACKLOG_DELAY_MS, false);
}

/**
 * Asks for a run `delayMs` from now, replacing the one that was waiting.
 * Requests that follow events (`gathered`) keep moving the run forward, but
 * not beyond the longest wait counted from the first of them.
 */
function request(delayMs: number, gathered = true): void {
  if (!started) return;
  if (running) {
    askedAgain = true;
    return;
  }
  const now = Date.now();
  let due = now + delayMs;
  if (gathered) {
    waitingSince ??= now;
    due = Math.min(due, waitingSince + TRIAGE_MAX_WAIT_MS);
  }
  due = Math.max(due, notBefore);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void runNow(), Math.max(0, due - now));
}

function onSyncDone(): void {
  request(TRIAGE_DEBOUNCE_MS);
}

/** Starts listening; the first run comes shortly after. Calling it twice changes nothing. */
export function startTriageScheduler(): void {
  if (started) return;
  started = true;
  window.addEventListener("velo-sync-done", onSyncDone);
  // Turning a switch on should not have to wait for the next mail.
  stopFeatures = onAiFeaturesChanged(() => {
    notBefore = 0;
    request(TRIAGE_DEBOUNCE_MS);
  });
  request(TRIAGE_STARTUP_DELAY_MS);
}

export function stopTriageScheduler(): void {
  started = false;
  window.removeEventListener("velo-sync-done", onSyncDone);
  stopFeatures?.();
  stopFeatures = null;
  if (timer) clearTimeout(timer);
  timer = null;
  running = false;
  askedAgain = false;
  notBefore = 0;
  waitingSince = null;
}
