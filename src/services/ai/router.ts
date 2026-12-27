import { bumpDayCounter, getSetting, readDayCounter, setSetting } from "@/services/db/settings";
import { useAiStatusStore, type AiServedBy } from "@/stores/aiStatusStore";
import { onAiConfigChanged } from "./configEvents";
import { isAiFeatureId, onAiFeaturesChanged, switchedOffReason, type AiFeatureId } from "./featureSwitches";
import { AiError, toAiError, type AiAttempt, type AiErrorCode } from "./errors";
import { emptyLineSentence, resolveLine, type ResolvedLineStep } from "./line";
import { textMark } from "./mark";
import { getProviderClient } from "./providerManager";
import { accountCredentialMark, accountProblem } from "./providers/registry";
import { isLocalKind, type AiAccount, type AiAccountKind, type AiMessage, type AiRequest, type AiTier } from "./types";

export type { AiTier } from "./types";

export interface AiTask {
  /** Which feature is asking (a feature id, or a short name for internal jobs). */
  feature: string;
  tier: AiTier;
  /**
   * The switches that allow the work: at least one must be on, together with
   * the master switch. Left out, it is the feature's own switch when
   * `feature` is one of the registry; an empty list says that only the
   * master switch governs it.
   */
  switches?: readonly AiFeatureId[];
  /**
   * Nobody asked for it with a click: it is counted in the day's automatic
   * jobs and stops at their limit, whichever line serves it. Jobs of the
   * background tier always are.
   */
  automatic?: boolean;
  /**
   * An automatic job the user is looking at a wait for (the draft prepared
   * when a reply is opened): it is counted like the others, but it does not
   * queue behind the ones nobody is waiting for.
   */
  userWaiting?: boolean;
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
  /** An empty text is a good answer ("nothing to report"), not a failure to be tried elsewhere. */
  allowEmpty?: boolean;
}

export interface AiRunResult {
  text: string;
  servedBy: AiServedBy;
  /** The steps that failed before the one that answered. */
  attempts: AiAttempt[];
  /**
   * True when the first step of the line did not answer: it failed, or it
   * was left alone because it is in cool-down (which leaves no attempt).
   */
  fellBack: boolean;
  /** The first step of the line, the one that should have answered. */
  first: { accountId: string; label: string; model: string };
}

export interface AiLineStepStatus {
  accountId: string;
  label: string;
  kind: AiAccountKind;
  model: string;
  /** Why the step cannot be used at all, or null. */
  problem: AiErrorCode | null;
  /**
   * Set while the step is being left alone after a failure, of its account
   * or of this model on it; `message` is the sentence that failure came with.
   */
  cooldown: AiCooldown | null;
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
/** How long a step is left alone after each kind of failure. */
const COOLDOWN_MS: Partial<Record<AiErrorCode, number>> = {
  AUTH_ERROR: 10 * MINUTE,
  QUOTA_EXCEEDED: 10 * MINUTE,
  MODEL_NOT_FOUND: 10 * MINUTE,
  RATE_LIMITED: MINUTE,
  NETWORK_ERROR: 30_000,
  TIMEOUT: 30_000,
};

/**
 * Failures that say something about one model only: the same account may be
 * on the line again with another model, and that step is still good. Every
 * other failure that pauses (key, quota, connection) is the account's, and
 * pauses all its steps.
 */
const MODEL_FAILURES: ReadonlySet<AiErrorCode> = new Set<AiErrorCode>(["RATE_LIMITED", "TIMEOUT", "MODEL_NOT_FOUND"]);

export interface AiCooldown {
  code: AiErrorCode;
  until: number;
  message?: string;
}

/** Pauses by account id, and by account id + model (see modelKey). */
const cooldowns = new Map<string, AiCooldown>();
const cooldownListeners = new Set<() => void>();

type StepRef = { account: { id: string }; model: string };

/** Account ids are UUIDs or plain names: the separator cannot be part of one. */
function modelKey(step: StepRef): string {
  return `${step.account.id}\u0000${step.model}`;
}

function cooldownsChanged(): void {
  for (const listener of [...cooldownListeners]) listener();
}

/**
 * Called when a step is put in cool-down or taken out of it before its
 * time (not when a cool-down simply runs out: `getLineStatus` gives the
 * time each one ends).
 */
export function onAiCooldownsChanged(listener: () => void): () => void {
  cooldownListeners.add(listener);
  return () => {
    cooldownListeners.delete(listener);
  };
}

function liveCooldown(key: string, now: number): AiCooldown | null {
  const entry = cooldowns.get(key);
  if (!entry) return null;
  if (entry.until <= now) {
    cooldowns.delete(key);
    return null;
  }
  return entry;
}

/** The pause that keeps this step out: its account's, or its own model's (the one that ends later). */
function activeCooldown(step: StepRef, now = Date.now()): AiCooldown | null {
  const ofAccount = liveCooldown(step.account.id, now);
  const ofModel = liveCooldown(modelKey(step), now);
  if (ofAccount && ofModel) return ofModel.until > ofAccount.until ? ofModel : ofAccount;
  return ofAccount ?? ofModel;
}

function pauseStep(step: StepRef, error: AiError): void {
  const pause = COOLDOWN_MS[error.code];
  if (!pause) return;
  const key = MODEL_FAILURES.has(error.code) ? modelKey(step) : step.account.id;
  cooldowns.set(key, { code: error.code, until: Date.now() + pause, message: error.message });
  cooldownsChanged();
}

/** An answer lifts the pause of the account and of this model on it, not of its other models. */
function resumeStep(step: StepRef): void {
  const hadAccount = cooldowns.delete(step.account.id);
  const hadModel = cooldowns.delete(modelKey(step));
  if (hadAccount || hadModel) cooldownsChanged();
}

export function clearAiCooldowns(): void {
  if (cooldowns.size === 0) return;
  cooldowns.clear();
  cooldownsChanged();
}

// A new key or a reordered line deserves a fresh try.
onAiConfigChanged(clearAiCooldowns);

/** A mark of each line as last read, with the accounts on it. */
const seenConfig: Partial<Record<AiTier, string>> = {};

/**
 * Accounts and lines are also edited from other windows, whose change notice
 * does not reach this one. The line is read again at every request, so a
 * line or an account that is not what it was the last time means the
 * configuration changed: cool-downs are dropped here too.
 */
function noteConfig(tier: AiTier, steps: ResolvedLineStep[]): void {
  const current = textMark(
    JSON.stringify(
      steps.map((s) => [s.accountId, s.model, s.account.kind, s.account.baseUrl, accountCredentialMark(s.account)]),
    ),
  );
  const before = seenConfig[tier];
  seenConfig[tier] = current;
  if (before !== undefined && before !== current) clearAiCooldowns();
}

/** The tier's line, noticing changes made elsewhere. */
async function readLineSteps(tier: AiTier): Promise<ResolvedLineStep[]> {
  const steps = await resolveLine(tier);
  noteConfig(tier, steps);
  return steps;
}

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

/** Whether a request counts among the automatic jobs of the day. */
function isAutomatic(task: AiTask): boolean {
  return task.tier === "background" || task.automatic === true;
}

/**
 * This window's own jobs today. The count that matters is the shared one in
 * the settings (every window adds to it); this is the floor used when that
 * one cannot be read or written.
 */
let ownUsage: { day: string; count: number } | null = null;
let backgroundTail: Promise<void> = Promise.resolve();

function localDay(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function usedToday(): Promise<number> {
  const today = localDay();
  const own = ownUsage?.day === today ? ownUsage.count : 0;
  try {
    return Math.max(own, readDayCounter(await getSetting(USAGE_KEY), today));
  } catch {
    return own;
  }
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

/** How many automatic jobs ran today (in every window) and how many are left. */
export async function getBackgroundBudget(): Promise<{ used: number; cap: number; remaining: number }> {
  const [used, cap] = await Promise.all([usedToday(), readDailyCap()]);
  return { used, cap, remaining: Math.max(0, cap - used) };
}

async function countBackgroundJob(): Promise<void> {
  const today = localDay();
  ownUsage = { day: today, count: (ownUsage?.day === today ? ownUsage.count : 0) + 1 };
  try {
    await bumpDayCounter(USAGE_KEY, today);
  } catch {
    // this window's own count still holds for the session
  }
}

/** Waits for this job's turn. A job that is stopped meanwhile leaves the queue at once, with its reason. */
async function acquireBackgroundSlot(stopped: Promise<never>): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const turn = backgroundTail;
  backgroundTail = turn.then(() => held);
  try {
    await Promise.race([turn, stopped]);
  } catch (err) {
    release();
    throw err;
  }
  return release;
}

// ---------------------------------------------------------------------------
// Running a request down the line
// ---------------------------------------------------------------------------

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AiError("ABORTED");
}

/** Fails when the switches the task depends on have been turned off, here or in another window. */
async function requireSwitches(task: AiTask): Promise<void> {
  const reason = await switchedOffReason(task.switches ?? (isAiFeatureId(task.feature) ? [task.feature] : []));
  if (reason) throw new AiError("NOT_CONFIGURED", reason);
}

/** The requests being served or waiting for their turn, each with what stops it when its switch goes off. */
const activeRuns = new Map<AbortController, AiTask>();

async function stopSwitchedOffRuns(): Promise<void> {
  for (const [gate, task] of [...activeRuns]) {
    try {
      await requireSwitches(task);
    } catch (err) {
      // Settings that cannot be read say nothing about the switch.
      if (err instanceof AiError) gate.abort(err);
    }
  }
}

// What is already on its way to a model is dropped too, not only what comes next.
onAiFeaturesChanged(() => void stopSwitchedOffRuns());

async function callStep<T>(
  tier: AiTier,
  req: AiRunRequest,
  step: ResolvedLineStep,
  parse: (text: string) => T,
  gate: AbortSignal,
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
  const onStop = () => controller.abort();
  req.signal?.addEventListener("abort", onStop, { once: true });
  gate.addEventListener("abort", onStop, { once: true });

  try {
    // The caller may have stopped while the line was being read.
    throwIfAborted(req.signal);
    gate.throwIfAborted();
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
    else if (gate.aborted) error = toAiError(gate.reason);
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
    req.signal?.removeEventListener("abort", onStop);
    gate.removeEventListener("abort", onStop);
  }
}

async function noStepsError(tier: AiTier): Promise<AiError> {
  return new AiError("NOT_CONFIGURED", await emptyLineSentence(tier));
}

interface LineResult<T> {
  value: T;
  servedBy: AiServedBy;
  attempts: AiAttempt[];
  fellBack: boolean;
  first: AiRunResult["first"];
}

/**
 * Tries the steps of the line until one answers. The switches and the line
 * are read again before EACH step: a request can wait long for its turn, or
 * for a slow model that then fails, and what the user has turned off or
 * taken off the line meanwhile must not get it.
 */
async function runLine<T>(
  task: AiTask,
  req: AiRunRequest,
  parse: (text: string) => T,
  gate: AbortSignal,
): Promise<LineResult<T>> {
  /** The step the user chose as the main one, as the line was when the request started. */
  let first: ResolvedLineStep | undefined;
  let firstError: AiError | undefined;
  const tried = new Set<string>();
  const attempts: AiAttempt[] = [];
  let counted = false;

  for (;;) {
    const steps = await readLineSteps(task.tier);
    throwIfAborted(req.signal);
    await requireSwitches(task);
    const pending = steps.filter((s) => !tried.has(modelKey(s)));
    first ??= pending[0];
    if (!first) throw await noStepsError(task.tier);

    // Steps in cool-down wait while any other step can still be tried;
    // when nothing else is left they are tried anyway, if somebody is
    // waiting for the answer. A job nobody asked for is not worth a call
    // that has just failed: it would only use up the day's limit.
    const now = Date.now();
    const ready = pending.find((s) => !activeCooldown(s, now));
    const step = ready ?? pending[0];
    if (!step) break;
    if (!ready && isAutomatic(task) && !task.userWaiting) {
      const pause = activeCooldown(step, now);
      if (pause) firstError ??= new AiError(pause.code, pause.message);
      break;
    }
    tried.add(modelKey(step));

    let error: AiError;
    const problem = accountProblem(step.account);
    if (problem) {
      error = new AiError(problem);
    } else {
      if (isAutomatic(task) && !counted) {
        if ((await getBackgroundBudget()).remaining <= 0) throw new AiError("DAILY_LIMIT");
        counted = true;
        await countBackgroundJob();
      }
      try {
        const value = await callStep(task.tier, req, step, parse, gate);
        resumeStep(step);
        const servedBy: AiServedBy = {
          accountId: step.account.id,
          label: step.account.label,
          kind: step.account.kind,
          model: step.model,
        };
        const fellBack = modelKey(step) !== modelKey(first);
        const main = { accountId: first.account.id, label: first.account.label, model: first.model };
        useAiStatusStore.getState().report({ feature: task.feature, tier: task.tier, servedBy, fellBack, first: main });
        return { value, servedBy, attempts, fellBack, first: main };
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        if (err.code === "ABORTED" || gate.aborted) throw err;
        error = err;
        pauseStep(step, error);
      }
    }
    // The main step's reason is the one worth showing; the earliest one
    // stands in for it when that step left the line before being tried.
    if (!firstError || modelKey(step) === modelKey(first)) firstError = error;
    attempts.push({ accountId: step.account.id, model: step.model, error: error.code });
  }

  const error = firstError ?? (await noStepsError(task.tier));
  error.attempts = attempts;
  throw error;
}

/** A promise that fails, with the reason, when the caller stops the request or its switch goes off. */
function whenStopped(signal: AbortSignal | undefined, gate: AbortSignal): { stopped: Promise<never>; dispose: () => void } {
  let onAbort!: () => void;
  let onGate!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new AiError("ABORTED"));
    onGate = () => reject(toAiError(gate.reason));
    if (signal?.aborted) onAbort();
    else if (gate.aborted) onGate();
    signal?.addEventListener("abort", onAbort, { once: true });
    gate.addEventListener("abort", onGate, { once: true });
  });
  stopped.catch(() => {});
  return {
    stopped,
    dispose: () => {
      signal?.removeEventListener("abort", onAbort);
      gate.removeEventListener("abort", onGate);
    },
  };
}

async function run<T>(task: AiTask, req: AiRunRequest, parse: (text: string) => T): Promise<LineResult<T>> {
  throwIfAborted(req.signal);
  const gate = new AbortController();
  activeRuns.set(gate, task);
  try {
    if (task.tier === "interactive" || task.userWaiting) return await runLine(task, req, parse, gate.signal);

    // Nothing to wait in the queue for when it could not run anyway.
    await requireSwitches(task);
    if ((await readLineSteps(task.tier)).length === 0) throw await noStepsError(task.tier);
    const stop = whenStopped(req.signal, gate.signal);
    let release: () => void;
    try {
      release = await acquireBackgroundSlot(stop.stopped);
    } finally {
      stop.dispose();
    }
    try {
      return await runLine(task, req, parse, gate.signal);
    } finally {
      release();
    }
  } finally {
    activeRuns.delete(gate);
  }
}

/**
 * Sends a request down the fallback line of the task's tier: the first step
 * that answers wins. Throws an AiError (the first step's, with `attempts`)
 * when none does.
 */
export async function runAi(task: AiTask, req: AiRunRequest): Promise<AiRunResult> {
  const { value, ...served } = await run(task, req, (text) => {
    if (!text.trim() && !req.allowEmpty) throw new AiError("BAD_RESPONSE");
    return text;
  });
  return { text: value, ...served };
}

/**
 * A provider's JSON mode can only write an object, so a model asked for a
 * list wraps it in one (`{"replies": [...]}`). When the document as it is
 * does not pass, and it is an object holding exactly one list, the list
 * itself is offered to `validate`.
 */
function validDocument<T>(document: unknown, validate: (value: unknown) => T | null): T | null {
  const value = validate(document);
  if (value !== null) return value;
  if (!document || typeof document !== "object" || Array.isArray(document)) return null;
  const lists = Object.values(document).filter((item) => Array.isArray(item));
  return lists.length === 1 ? validate(lists[0]) : null;
}

/**
 * Like runAi for answers that must be JSON. A step whose answer does not
 * parse, or that `validate` turns down (returns null), counts as failed and
 * the next one is tried. A list that came wrapped in an object is unwrapped
 * (see validDocument); prompts that ask for an object work with every
 * provider as they are.
 */
export async function runAiJson<T>(
  task: AiTask,
  req: AiRunRequest,
  validate: (value: unknown) => T | null,
): Promise<{ value: T } & Omit<AiRunResult, "text">> {
  return run(task, { ...req, json: true }, (text) => {
    const document = extractJsonDocument(text);
    const value = document === undefined ? null : validDocument(document, validate);
    if (value === null) throw new AiError("BAD_RESPONSE");
    return value;
  });
}



/** True when the master switch is on and the tier's line has a usable step. */
export async function isAiAvailable(tier: AiTier = "interactive"): Promise<boolean> {
  try {
    if ((await switchedOffReason([])) !== null) return false;
    return (await readLineSteps(tier)).some((step) => accountProblem(step.account) === null);
  } catch {
    return false;
  }
}

/**
 * Fails, with the sentence to show, when nothing could answer on this line:
 * AI is off, the line is empty, or none of its accounts can be used. For
 * work that starts with something else than a call to a model.
 */
export async function requireUsableLine(tier: AiTier = "interactive"): Promise<void> {
  await requireSwitches({ feature: "", tier });
  const steps = await readLineSteps(tier);
  if (steps.length === 0) throw await noStepsError(tier);
  const problems = steps.map((step) => accountProblem(step.account));
  const [first] = problems;
  if (first && problems.every((problem) => problem !== null)) throw new AiError(first);
}

/** The line as the router sees it right now, for the settings page. */
export async function getLineStatus(tier: AiTier = "interactive"): Promise<AiLineStepStatus[]> {
  const steps = await readLineSteps(tier);
  const now = Date.now();
  return steps.map((step) => ({
    accountId: step.account.id,
    label: step.account.label,
    kind: step.account.kind,
    model: step.model,
    problem: accountProblem(step.account),
    cooldown: activeCooldown(step, now),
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

/** Forgets cool-downs, this window's count of the day and the queue. */
export function resetAiRouterState(): void {
  cooldowns.clear();
  seenConfig.interactive = undefined;
  seenConfig.background = undefined;
  ownUsage = null;
  activeRuns.clear();
  backgroundTail = Promise.resolve();
}
