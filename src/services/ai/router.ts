import { getSetting, setSetting } from "@/services/db/settings";
import { useAiStatusStore, type AiServedBy } from "@/stores/aiStatusStore";
import { onAiConfigChanged } from "./configEvents";
import { AiError, toAiError, type AiAttempt, type AiErrorCode } from "./errors";
import { resolveLine, type ResolvedLineStep } from "./line";
import { getProviderClient } from "./providerManager";
import { accountProblem } from "./providers/registry";
import { isLocalKind, type AiAccount, type AiAccountKind, type AiMessage, type AiRequest, type AiTier } from "./types";

export type { AiTier } from "./types";

export interface AiTask {
  /** Which feature is asking (a feature id, or a short name for internal jobs). */
  feature: string;
  tier: AiTier;
}

export interface AiRunRequest extends Omit<AiRequest, "messages" | "onActivity"> {
  /**
   * Either the messages, or a function that builds them for the step being
   * tried: local models take far less text than cloud ones.
   */
  messages: AiMessage[] | ((budget: { maxInputChars: number }) => AiMessage[]);
  /** Text already streamed must be discarded: another step is starting over. */
  onRestart?: () => void;
  /** Overrides how long a step may stay silent before it is abandoned. */
  timeoutMs?: number;
}

export interface AiRunResult {
  text: string;
  servedBy: AiServedBy;
  /** The steps that failed before the one that answered. */
  attempts: AiAttempt[];
}

export interface AiLineStepStatus {
  accountId: string;
  label: string;
  kind: AiAccountKind;
  model: string;
  /** Why the step cannot be used at all, or null. */
  problem: AiErrorCode | null;
  /** Set while the account is being left alone after a failure. */
  cooldown: { code: AiErrorCode; until: number } | null;
}

/** Characters of input a step is given when its account does not say otherwise. */
export const CLOUD_INPUT_CHARS = 120_000;
export const LOCAL_INPUT_CHARS = 16_000;

/** How long a step may stay silent (no first byte, or no further data) before the next one is tried. */
export const SILENCE_TIMEOUT_MS: Record<AiTier, number> = {
  interactive: 45_000,
  background: 90_000,
};

export const DEFAULT_BACKGROUND_DAILY_CAP = 400;

const MINUTE = 60_000;
/** How long an account is left alone after each kind of failure. */
const COOLDOWN_MS: Partial<Record<AiErrorCode, number>> = {
  AUTH_ERROR: 10 * MINUTE,
  QUOTA_EXCEEDED: 10 * MINUTE,
  RATE_LIMITED: MINUTE,
  NETWORK_ERROR: 30_000,
  TIMEOUT: 30_000,
};

const cooldowns = new Map<string, { code: AiErrorCode; until: number }>();

function activeCooldown(accountId: string, now = Date.now()) {
  const entry = cooldowns.get(accountId);
  if (!entry) return null;
  if (entry.until <= now) {
    cooldowns.delete(accountId);
    return null;
  }
  return entry;
}

export function clearAiCooldowns(): void {
  cooldowns.clear();
}

// A new key or a reordered line deserves a fresh try.
onAiConfigChanged(clearAiCooldowns);

export function inputBudgetFor(account: AiAccount): number {
  const override = account.meta.maxInputChars;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return Math.floor(override);
  return isLocalKind(account.kind) ? LOCAL_INPUT_CHARS : CLOUD_INPUT_CHARS;
}

// ---------------------------------------------------------------------------
// Automatic jobs: one at a time, and a daily ceiling
// ---------------------------------------------------------------------------

const USAGE_KEY = "ai_background_usage";
const CAP_KEY = "ai_background_daily_cap";

let usage: { day: string; count: number } | null = null;
let backgroundTail: Promise<void> = Promise.resolve();

function localDay(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function loadUsage(): Promise<{ day: string; count: number }> {
  const today = localDay();
  if (!usage) {
    try {
      const saved = JSON.parse((await getSetting(USAGE_KEY)) ?? "null") as { day?: unknown; count?: unknown } | null;
      if (saved && typeof saved.day === "string" && typeof saved.count === "number") {
        usage = { day: saved.day, count: saved.count };
      }
    } catch {
      // unreadable counter: start from zero
    }
  }
  if (!usage || usage.day !== today) usage = { day: today, count: 0 };
  return usage;
}

async function readDailyCap(): Promise<number> {
  const raw = await getSetting(CAP_KEY);
  if (raw === null || raw.trim() === "") return DEFAULT_BACKGROUND_DAILY_CAP;
  const cap = Number(raw);
  return Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_BACKGROUND_DAILY_CAP;
}

/** Sets how many automatic jobs may run each day (0 stops them). */
export async function setBackgroundDailyCap(cap: number): Promise<void> {
  const clean = Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_BACKGROUND_DAILY_CAP;
  await setSetting(CAP_KEY, String(clean));
}

/** How many automatic jobs ran today and how many are left. */
export async function getBackgroundBudget(): Promise<{ used: number; cap: number; remaining: number }> {
  const [{ count }, cap] = await Promise.all([loadUsage(), readDailyCap()]);
  return { used: count, cap, remaining: Math.max(0, cap - count) };
}

async function countBackgroundJob(): Promise<void> {
  const current = await loadUsage();
  current.count += 1;
  try {
    await setSetting(USAGE_KEY, JSON.stringify(current));
  } catch {
    // the in-memory count still holds for this session
  }
}

function acquireBackgroundSlot(): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = backgroundTail.then(() => release);
  backgroundTail = backgroundTail.then(() => held);
  return ready;
}

// ---------------------------------------------------------------------------
// Running a request down the line
// ---------------------------------------------------------------------------

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AiError("ABORTED");
}

async function isMasterSwitchOn(): Promise<boolean> {
  return (await getSetting("ai_enabled")) !== "false";
}

async function callStep<T>(
  tier: AiTier,
  req: AiRunRequest,
  step: ResolvedLineStep,
  parse: (text: string) => T,
): Promise<T> {
  const { account, model } = step;
  // A failure in the caller's own builder is the caller's to see, unless it
  // is an AiError (text that cannot fit this step), which just fails the step.
  const messages =
    typeof req.messages === "function" ? req.messages({ maxInputChars: inputBudgetFor(account) }) : req.messages;

  const silenceMs = req.timeoutMs ?? SILENCE_TIMEOUT_MS[tier];
  const controller = new AbortController();
  let timedOut = false;
  let streamed = false;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stillAlive = () => {
    if (finished) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, silenceMs);
  };
  const onCallerAbort = () => controller.abort();
  req.signal?.addEventListener("abort", onCallerAbort, { once: true });

  try {
    // The caller may have stopped while the line was being read.
    throwIfAborted(req.signal);
    stillAlive();
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    });
    const client = await Promise.race([getProviderClient(account, model), stopped]);
    const answer = client.generate({
      system: req.system,
      messages,
      maxTokens: req.maxTokens,
      json: req.json,
      signal: controller.signal,
      onActivity: stillAlive,
      // Always streaming, even when the caller does not listen: it is how a
      // silent server is told apart from a slow one.
      onDelta: (delta) => {
        if (finished || controller.signal.aborted) return;
        stillAlive();
        if (req.onDelta) {
          streamed = true;
          req.onDelta(delta);
        }
      },
    });
    // A provider that ignores the signal must not keep the line waiting.
    answer.catch(() => {});
    return parse(await Promise.race([answer, stopped]));
  } catch (err) {
    let error: AiError;
    if (req.signal?.aborted) error = new AiError("ABORTED");
    else if (timedOut) error = new AiError("TIMEOUT");
    else {
      error = toAiError(err, account.kind);
      // Nobody asked to stop: whatever cut the call short was the connection.
      if (error.code === "ABORTED") error = new AiError("NETWORK_ERROR", undefined, error.detail);
    }
    if (streamed && error.code !== "ABORTED") req.onRestart?.();
    throw error;
  } finally {
    finished = true;
    clearTimeout(timer);
    req.signal?.removeEventListener("abort", onCallerAbort);
  }
}

async function runLine<T>(
  task: AiTask,
  req: AiRunRequest,
  steps: ResolvedLineStep[],
  parse: (text: string) => T,
): Promise<{ value: T; servedBy: AiServedBy; attempts: AiAttempt[] }> {
  const first = steps[0];
  if (!first) throw new AiError("NOT_CONFIGURED");

  const pending = [...steps];
  const errors = new Map<ResolvedLineStep, AiError>();
  const attempts: AiAttempt[] = [];
  let counted = false;

  while (pending.length > 0) {
    // Accounts in cool-down wait while any other step can still be tried;
    // when nothing else is left they are tried anyway.
    const now = Date.now();
    const ready = pending.findIndex((s) => !activeCooldown(s.account.id, now));
    const step = pending.splice(ready === -1 ? 0 : ready, 1)[0];
    if (!step) break;

    let error: AiError;
    const problem = accountProblem(step.account);
    if (problem) {
      error = new AiError(problem);
    } else {
      if (task.tier === "background" && !counted) {
        counted = true;
        await countBackgroundJob();
      }
      try {
        const value = await callStep(task.tier, req, step, parse);
        cooldowns.delete(step.account.id);
        const servedBy: AiServedBy = {
          accountId: step.account.id,
          label: step.account.label,
          kind: step.account.kind,
          model: step.model,
        };
        useAiStatusStore.getState().report({
          feature: task.feature,
          tier: task.tier,
          servedBy,
          fellBack: step !== first,
          firstLabel: first.account.label,
        });
        return { value, servedBy, attempts };
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        if (err.code === "ABORTED") throw err;
        error = err;
        const pause = COOLDOWN_MS[error.code];
        if (pause) cooldowns.set(step.account.id, { code: error.code, until: Date.now() + pause });
      }
    }
    errors.set(step, error);
    attempts.push({ accountId: step.account.id, model: step.model, error: error.code });
  }

  // The first step is the one the user chose as their main model: its reason
  // is the one worth showing.
  const error = errors.get(first) ?? new AiError("NOT_CONFIGURED");
  error.attempts = attempts;
  throw error;
}

async function run<T>(
  task: AiTask,
  req: AiRunRequest,
  parse: (text: string) => T,
): Promise<{ value: T; servedBy: AiServedBy; attempts: AiAttempt[] }> {
  throwIfAborted(req.signal);
  if (!(await isMasterSwitchOn())) {
    throw new AiError("NOT_CONFIGURED", "Le funzioni AI sono spente. Puoi riaccenderle nelle impostazioni.");
  }

  const steps = await resolveLine(task.tier);
  if (task.tier === "interactive") {
    if (steps.length === 0) throw new AiError("NOT_CONFIGURED");
    return runLine(task, req, steps, parse);
  }

  // Automatic jobs use only the accounts the user put in their own line.
  if (steps.length === 0) {
    throw new AiError("NOT_CONFIGURED", "Nessun account AI è abilitato per i lavori automatici.");
  }
  const release = await acquireBackgroundSlot();
  try {
    throwIfAborted(req.signal);
    if ((await getBackgroundBudget()).remaining <= 0) {
      throw new AiError(
        "QUOTA_EXCEEDED",
        "I lavori automatici hanno raggiunto il limite di oggi. Riprendono domani.",
      );
    }
    return await runLine(task, req, steps, parse);
  } finally {
    release();
  }
}

/**
 * Sends a request down the fallback line of the task's tier: the first step
 * that answers wins. Throws an AiError (the first step's, with `attempts`)
 * when none does.
 */
export async function runAi(task: AiTask, req: AiRunRequest): Promise<AiRunResult> {
  const { value, servedBy, attempts } = await run(task, req, (text) => {
    if (!text.trim()) throw new AiError("BAD_RESPONSE");
    return text;
  });
  return { text: value, servedBy, attempts };
}

/**
 * Like runAi for answers that must be JSON. A step whose answer does not
 * parse, or that `validate` turns down (returns null), counts as failed and
 * the next one is tried.
 */
export async function runAiJson<T>(
  task: AiTask,
  req: AiRunRequest,
  validate: (value: unknown) => T | null,
): Promise<{ value: T } & Omit<AiRunResult, "text">> {
  return run(task, { ...req, json: true }, (text) => {
    const document = extractJsonDocument(text);
    const value = document === undefined ? null : validate(document);
    if (value === null) throw new AiError("BAD_RESPONSE");
    return value;
  });
}

/** True when the master switch is on and the tier's line has a usable step. */
export async function isAiAvailable(tier: AiTier = "interactive"): Promise<boolean> {
  try {
    if (!(await isMasterSwitchOn())) return false;
    return (await resolveLine(tier)).some((step) => accountProblem(step.account) === null);
  } catch {
    return false;
  }
}

/** The line as the router sees it right now, for the settings page. */
export async function getLineStatus(tier: AiTier = "interactive"): Promise<AiLineStepStatus[]> {
  const now = Date.now();
  return (await resolveLine(tier)).map((step) => ({
    accountId: step.account.id,
    label: step.account.label,
    kind: step.account.kind,
    model: step.model,
    problem: accountProblem(step.account),
    cooldown: activeCooldown(step.account.id, now),
  }));
}

// ---------------------------------------------------------------------------
// JSON out of a model's answer
// ---------------------------------------------------------------------------

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Where the JSON value starting at `start` ends, or -1. */
function matchingEnd(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/**
 * The JSON document in a model's answer: models wrap it in code fences or put
 * a sentence around it however firmly they are told not to. Returns
 * `undefined` when there is none.
 */
export function extractJsonDocument(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const whole = tryParse(trimmed);
  if (whole !== undefined) return whole;

  for (const fence of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const fenced = tryParse((fence[1] ?? "").trim());
    if (fenced !== undefined) return fenced;
  }

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = matchingEnd(trimmed, i);
    if (end === -1) continue;
    const candidate = tryParse(trimmed.slice(i, end + 1));
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

/** Forgets cool-downs, the day's count and the queue. */
export function resetAiRouterState(): void {
  cooldowns.clear();
  usage = null;
  backgroundTail = Promise.resolve();
}
