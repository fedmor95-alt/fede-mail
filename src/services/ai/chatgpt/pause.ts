import type { AiErrorCode } from "../errors";

/**
 * Why requests on an account's ChatGPT plan are being held back. Each is an
 * answer OpenAI documents as one not to repeat the request after: the plan
 * (or the limit set for this app) is used up, the account or its workspace
 * may not use the plan from other apps, the request was not admitted from
 * here, or the sign-in lacks the plan permission.
 */
export type ChatGptPlanPauseReason = "usage_limit" | "not_eligible" | "not_allowed" | "no_permission";

export interface ChatGptPlanPause {
  reason: ChatGptPlanPauseReason;
  /** The error every request gets while the pause lasts, as OpenAI's answer was read. */
  code: AiErrorCode;
  /** The Italian sentence for the user. */
  message: string;
  detail?: string;
  /** When the pause began and when the next request is let through, in milliseconds since the epoch. */
  since: number;
  until: number;
}

/** What the compact notice shows: a pause the user has not been told about yet. */
export interface ChatGptPlanNotice {
  id: number;
  accountId: string;
  reason: ChatGptPlanPauseReason;
  message: string;
}

/**
 * How long nothing is sent after one of those answers. OpenAI gives no time
 * at which a limit resets (and says not to guess one): after this long a
 * single request is let through to find out, and its answer decides.
 */
export const CHATGPT_PLAN_PAUSE_MS = 10 * 60_000;

/** A pause that follows another for the same reason within this time is not announced again. */
const ANNOUNCE_AGAIN_MS = 6 * 60 * 60_000;

const pauses = new Map<string, ChatGptPlanPause>();
const announced = new Map<string, { reason: ChatGptPlanPauseReason; at: number }>();
const listeners = new Set<() => void>();
let notice: ChatGptPlanNotice | null = null;
let nextNoticeId = 1;

function changed(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Called when a pause begins or is lifted before its time, and when the
 * notice changes (not when a pause simply runs out: `until` says when).
 */
export function onChatGptPlanPauseChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Holds back the requests on the account's plan from `now` for CHATGPT_PLAN_PAUSE_MS. */
export function pauseChatGptPlan(
  accountId: string,
  cause: Pick<ChatGptPlanPause, "reason" | "code" | "message" | "detail">,
  now = Date.now(),
): void {
  pauses.set(accountId, { ...cause, since: now, until: now + CHATGPT_PLAN_PAUSE_MS });

  // The request let through at the end of a pause usually gets the same
  // answer: that is the same state going on, not news.
  const before = announced.get(accountId);
  if (!before || before.reason !== cause.reason || now - before.at > ANNOUNCE_AGAIN_MS) {
    notice = { id: nextNoticeId++, accountId, reason: cause.reason, message: cause.message };
  }
  announced.set(accountId, { reason: cause.reason, at: now });
  changed();
}

/** The pause the account is in at `now`, or null. The same object is returned until the pause changes. */
export function getChatGptPlanPause(accountId: string, now = Date.now()): ChatGptPlanPause | null {
  const pause = pauses.get(accountId);
  if (!pause) return null;
  if (pause.until <= now) {
    pauses.delete(accountId);
    return null;
  }
  return pause;
}

/**
 * Lifts the pause of an account: a request went through, the user signed in
 * again or disconnected, or asked to try now. The next pause is news again.
 */
export function clearChatGptPlanPause(accountId: string): void {
  const hadPause = pauses.delete(accountId);
  const hadRecord = announced.delete(accountId);
  const hadNotice = notice?.accountId === accountId;
  if (hadNotice) notice = null;
  if (hadPause || hadRecord || hadNotice) changed();
}

export function getChatGptPlanNotice(): ChatGptPlanNotice | null {
  return notice;
}

export function dismissChatGptPlanNotice(): void {
  if (!notice) return;
  notice = null;
  changed();
}

/** Forgets every pause and notice (tests). */
export function resetChatGptPlanPauses(): void {
  pauses.clear();
  announced.clear();
  notice = null;
  changed();
}
