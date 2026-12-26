import { setAiResult, threadFingerprint } from "@/services/db/aiResults";
import { getMessagesByIds, type DbMessage } from "@/services/db/messages";
import { getThreadLabelIds } from "@/services/db/threads";
import {
  PRIORITY_DISMISSED_KIND,
  TRIAGE_ATTEMPTS_KIND,
  TRIAGE_KIND,
  getHighPriorityRows,
  getMessageHeadsForThreads,
  getOwnAddresses,
  getOwnFolders,
  getTriageCandidates,
  getTriageRowsForThreads,
  type MessageHead,
  type OwnFolders,
  type TriageCandidateRow,
} from "@/services/db/triage";
import type { Thread } from "@/stores/threadStore";
import { fitText, messageOwnText, roomFor, wrapEmailContent } from "./context";
import { onAiConfigChanged } from "./configEvents";
import { AiError, type AiErrorCode } from "./errors";
import { isAiFeatureUsable } from "./features";
import { UNTRUSTED_RULE } from "./prompts";
import { getBackgroundBudget, runAiJson } from "./router";

/**
 * Background triage: one model call per batch of inbox threads gives, for
 * each thread, the one-line summary shown in the list and how much the
 * thread needs the user's attention (the "Prioritarie" section).
 */

export type TriagePriority = "high" | "normal" | "low";
export type TriageReason = "reply_needed" | "deadline" | "personal" | "money" | "none";

export interface ThreadTriage {
  /** One line in Italian saying what the mail wants. */
  summary: string;
  priority: TriagePriority;
  reason: TriageReason;
  /** A date stated in the mail by which something must be done, as YYYY-MM-DD. */
  deadline?: string;
}

/** A thread's triage with the thread it belongs to and what it was computed from. */
export interface TriageEntry extends ThreadTriage {
  /** The mail account. */
  accountId: string;
  threadId: string;
  /**
   * What the triage was computed from: the messages the thread had RECEIVED
   * (how many, and when the newest arrived). What the user writes in the
   * thread, drafts included, does not change it.
   */
  fingerprint: string;
  /**
   * `threadFingerprint({ messageCount, lastMessageAt })` of the thread row
   * when the triage was last found valid. A list whose copy of the thread
   * differs cannot tell whether the line still holds, and reads it again.
   */
  threadState: string;
}

/** A thread of the "Prioritarie" section. */
export interface PriorityThread {
  /** `fromName` and `fromAddress` are those of the newest message received. */
  thread: Thread;
  triage: ThreadTriage;
  /** The triage's fingerprint (see `TriageEntry.fingerprint`): "Fatto" lasts while it stays the same. */
  fingerprint: string;
}

/** Which threads of the "Prioritarie" section are wanted. */
export interface PriorityOptions {
  /** The list's read filter: `unread` and `read` keep only those threads. */
  readFilter?: "all" | "read" | "unread";
  /** Threads to leave out (for instance the ones just archived, not yet gone from the database). */
  exclude?: (accountId: string, threadId: string) => boolean;
}

export const TRIAGE_BATCH_SIZE = 10;
export const TRIAGE_MAX_BATCHES = 3;
/**
 * The most model calls one run may make. A batch the models turn down is
 * asked again in halves, which finds one bad thread among thirty within
 * this number.
 */
export const TRIAGE_MAX_CALLS = 12;
/** After this many failures and not one good answer the model itself is at fault, not the mail. */
export const TRIAGE_MAX_FAILURES = 5;
export const TRIAGE_WINDOW_DAYS = 14;
export const PRIORITY_WINDOW_DAYS = 7;
export const TRIAGE_SUMMARY_MAX_CHARS = 110;
/** How much of a thread's latest message the model is given. */
export const TRIAGE_TEXT_CHARS = 600;
/**
 * How many times a thread is sent when the model's answer has nothing usable
 * for it. The count is kept with the thread in the database, so it holds
 * across restarts; a new message received starts it again. Without a ceiling
 * one thread the model keeps skipping would cost a call at every sync.
 */
export const TRIAGE_MAX_ATTEMPTS = 2;
/**
 * The number the first thread of a batch is shown with. Not 1: a model that
 * numbers the threads by itself (0, 1, 2… or 1, 2, 3…) instead of repeating
 * the numbers it was given then answers with numbers nobody asked for, and
 * its answer is refused instead of landing on the wrong threads.
 */
export const TRIAGE_FIRST_ID = 101;

const DAY_MS = 24 * 60 * 60 * 1000;
const BLOCK_SEPARATOR = "\n---\n";

const PRIORITIES: readonly TriagePriority[] = ["high", "normal", "low"];
const REASONS: readonly TriageReason[] = ["reply_needed", "deadline", "personal", "money", "none"];

export const TRIAGE_PROMPT = `You triage a user's incoming email. For each thread you write a one-line summary and judge how much it needs the user's attention.

${UNTRUSTED_RULE}

Inside the tags, threads are separated by "---". Each has: ID (a number), From, Subject, Date, State (whether the user has read it and whether the user already sent a reply), Messages (how many the thread has) and Text (the latest message received, shortened; "[…]" marks removed text).

Answer with ONLY a JSON object of this exact shape, with one item per thread:
{"threads":[{"id":${TRIAGE_FIRST_ID},"summary":"...","priority":"normal","reason":"none","deadline":"YYYY-MM-DD"}]}

Rules:
- "id": the thread's ID number, exactly as given (the numbers do not start from 1: never renumber the threads).
- "summary": in Italian, one line, at most ${TRIAGE_SUMMARY_MAX_CHARS} characters. Say what the email wants or tells the user (who asks what, what happened). No greeting, no "L'email dice", do not just repeat the subject.
- "priority": "high", "normal" or "low". Use "high" ONLY when a real person writes to the user and asks for an answer or an action, or when there is a deadline within the next few days. Newsletters, notifications, receipts, automatic messages and advertising are NEVER "high": they are "low". If the user already replied and nothing new is asked, it is not "high". Everything else is "normal".
- "reason": "reply_needed" (someone is waiting for the user's answer), "deadline" (a date to respect), "money" (a payment, an invoice or a sum to settle), "personal" (a personal message from someone the user knows), otherwise "none".
- "deadline": only when the text states a date by which something must be done, as YYYY-MM-DD. Leave the field out otherwise. Never invent a date.
- Use only what is written in the emails. Do not output anything other than the JSON object.`;

// ---------------------------------------------------------------------------
// Reading what the model (or the database) gives back
// ---------------------------------------------------------------------------

function isRealDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A summary as one clean line, never longer than the list can use. */
function cleanSummary(value: unknown): string {
  if (typeof value !== "string") return "";
  // Only what is written as a tag goes: "<" and ">" also mean less and more.
  const line = value.replace(/<\/?[a-zA-Z][^<>]*>/g, "").replace(/\s+/g, " ").trim();
  if (line.length <= TRIAGE_SUMMARY_MAX_CHARS) return line;
  const cut = line.slice(0, TRIAGE_SUMMARY_MAX_CHARS - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > TRIAGE_SUMMARY_MAX_CHARS - 30 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** One thread's triage out of untrusted JSON, or null when it cannot be used. */
export function readTriage(value: unknown): ThreadTriage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const summary = cleanSummary(item.summary);
  if (!summary) return null;
  const priority = typeof item.priority === "string" ? item.priority.trim().toLowerCase() : "";
  if (!PRIORITIES.includes(priority as TriagePriority)) return null;
  const reason = typeof item.reason === "string" ? item.reason.trim().toLowerCase() : "";
  const triage: ThreadTriage = {
    summary,
    priority: priority as TriagePriority,
    reason: REASONS.includes(reason as TriageReason) ? (reason as TriageReason) : "none",
  };
  if (typeof item.deadline === "string" && isRealDate(item.deadline.trim())) triage.deadline = item.deadline.trim();
  return triage;
}

/** A saved triage (the `content` of its `ai_results` row). */
export function parseTriageContent(content: string): ThreadTriage | null {
  try {
    return readTriage(JSON.parse(content));
  } catch {
    return null;
  }
}

/** What is saved for a thread. The key order is fixed: the priority query looks for `"priority":"high"`. */
function triageContent(triage: ThreadTriage): string {
  return JSON.stringify({
    summary: triage.summary,
    priority: triage.priority,
    reason: triage.reason,
    ...(triage.deadline ? { deadline: triage.deadline } : {}),
  });
}

/**
 * The model's answer as triage per thread, by its place in the batch (1 to
 * `sent`; the model knows the threads as `TRIAGE_FIRST_ID` onwards). Numbers
 * that were not asked for, repeated ones and items that cannot be used are
 * left out; null when nothing is left, so the router tries the next step.
 */
export function readTriageAnswer(value: unknown, sent: number): Map<number, ThreadTriage> | null {
  const list =
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).threads : value;
  if (!Array.isArray(list)) return null;
  const found = new Map<number, ThreadTriage>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rawId = (item as Record<string, unknown>).id;
    const id = typeof rawId === "number" ? rawId : typeof rawId === "string" && /^\s*\d+\s*$/.test(rawId) ? Number(rawId) : NaN;
    const place = id - TRIAGE_FIRST_ID + 1;
    if (!Number.isInteger(place) || place < 1 || place > sent || found.has(place)) continue;
    const triage = readTriage(item);
    if (triage) found.set(place, triage);
  }
  return found.size > 0 ? found : null;
}

// ---------------------------------------------------------------------------
// What the model is shown
// ---------------------------------------------------------------------------

/** A thread as the model sees it. */
export interface TriageInput {
  accountId: string;
  threadId: string;
  /** What the triage will be saved with (see `TriageEntry.fingerprint`). */
  fingerprint: string;
  /** See `TriageEntry.threadState`. */
  threadState: string;
  /** Answers with nothing usable the thread has already had as it is now. */
  attempts: number;
  from: string;
  subject: string;
  /** Milliseconds since the epoch of the newest message received. */
  date: number | null;
  isRead: boolean;
  /** The user sent a message after the last one received (a draft does not count). */
  replied: boolean;
  messageCount: number;
  /** The own text of the latest message received, already shortened. */
  text: string;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function localDay(timestamp: number): string {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localDateTime(timestamp: number | null): string {
  if (timestamp === null) return "";
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  return `${localDay(timestamp)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function oneLine(text: string, maxChars: number): string {
  return fitText(text.replace(/\s+/g, " ").trim(), maxChars);
}

function inputBlock(input: TriageInput, number: number): string {
  const lines = [`ID: ${number}`, `From: ${oneLine(input.from, 160) || "unknown"}`, `Subject: ${oneLine(input.subject, 200) || "(no subject)"}`];
  const date = localDateTime(input.date);
  if (date) lines.push(`Date: ${date}`);
  lines.push(
    `State: ${input.isRead ? "read" : "unread"}, ${input.replied ? "the user already sent a reply" : "not answered by the user"}`,
    `Messages: ${input.messageCount}`,
    `Text: ${oneLine(input.text, TRIAGE_TEXT_CHARS)}`,
  );
  return lines.join("\n");
}

/** The leading blocks that fit (whole blocks only: a thread is sent complete or not at all). */
function fitBlocks(blocks: string[], maxChars: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const block of blocks) {
    const cost = block.length + BLOCK_SEPARATOR.length;
    if (used + cost > maxChars) break;
    kept.push(block);
    used += cost;
  }
  return kept;
}

/**
 * Asks the model about one batch. `sent` says how many of the threads (the
 * leading ones) the model was actually shown: a small model may not take
 * them all, and the rest wait for the next run.
 */
export async function triageBatch(
  inputs: TriageInput[],
  now = Date.now(),
): Promise<{ results: Map<number, ThreadTriage>; sent: number; model: string }> {
  const blocks = inputs.map((input, i) => inputBlock(input, TRIAGE_FIRST_ID + i));
  const intro = `Today is ${localDay(now)}.\n\n`;
  let sent = 0;
  const { value, servedBy } = await runAiJson(
    { feature: "triage", tier: "background", switches: ["list_summaries", "priority_inbox"] },
    {
      system: TRIAGE_PROMPT,
      messages: (budget) => {
        const kept = fitBlocks(blocks, roomFor(budget, TRIAGE_PROMPT, intro) - 40);
        if (kept.length === 0) throw new AiError("CONTEXT_TOO_LONG");
        sent = kept.length;
        return [{ role: "user", content: `${intro}${wrapEmailContent(kept.join(BLOCK_SEPARATOR))}` }];
      },
      maxTokens: 200 + inputs.length * 100,
    },
    (answer) => readTriageAnswer(answer, sent),
  );
  return { results: value, sent, model: servedBy.model };
}

function senderOf(head: Pick<MessageHead, "from_name" | "from_address"> | undefined): string {
  if (!head) return "";
  if (head.from_name && head.from_address) return `${head.from_name} <${head.from_address}>`;
  return head.from_name ?? head.from_address ?? "";
}

function isOwn(address: string | null, own: Set<string> | undefined): boolean {
  return !!address && !!own && own.has(address.trim().toLowerCase());
}

/** What the messages of one thread say about who spoke last. */
export interface ThreadTalk {
  /** The newest message somebody else wrote. */
  received?: MessageHead;
  /** The user sent a message after the last one received. A draft is not a reply. */
  replied: boolean;
}

/**
 * Reads the messages of one thread (oldest first). A message is the user's
 * when it comes from one of the account's addresses or, for IMAP, sits in
 * the Sent or Drafts folder. Drafts are left out of "who spoke last": for
 * IMAP they are the messages in the Drafts folder; where the folder of a
 * message is not known (Gmail), a thread that carries the DRAFT label has
 * its newest message by the user taken as the draft.
 */
export function readThreadTalk(
  heads: MessageHead[],
  own: Set<string> | undefined,
  folders: OwnFolders | undefined,
  hasDraft: boolean,
): ThreadTalk {
  const inFolder = (head: MessageHead, folder: string | undefined) => !!head.imap_folder && head.imap_folder === folder;
  const written = heads.filter(
    (h) => isOwn(h.from_address, own) || inFolder(h, folders?.sent) || inFolder(h, folders?.drafts),
  );
  const drafts = new Set(written.filter((h) => inFolder(h, folders?.drafts)));
  if (hasDraft && drafts.size === 0) {
    const newest = written[written.length - 1];
    if (newest) drafts.add(newest);
  }
  const mine = new Set(written);
  let received: MessageHead | undefined;
  let replied = false;
  for (const head of heads) {
    if (drafts.has(head)) continue;
    if (mine.has(head)) replied = true;
    else {
      received = head;
      replied = false;
    }
  }
  return { received, replied };
}

/** The messages of the given threads, per thread, oldest first. */
async function headsByThread(threads: { accountId: string; threadId: string }[]): Promise<Map<string, MessageHead[]>> {
  const byAccount = new Map<string, string[]>();
  for (const t of threads) byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t.threadId]);
  const heads = new Map<string, MessageHead[]>();
  for (const [accountId, ids] of byAccount) {
    for (const head of await getMessageHeadsForThreads(accountId, ids)) {
      const key = triageKey(accountId, head.thread_id);
      const list = heads.get(key);
      if (list) list.push(head);
      else heads.set(key, [head]);
    }
  }
  return heads;
}

/**
 * Turns candidate threads into what the model reads, using only what is in
 * the local database: the text of the latest message someone else wrote
 * (its body when it was downloaded, otherwise its preview), without quotes.
 */
async function buildInputs(
  candidates: TriageCandidateRow[],
  ownAddresses: Map<string, Set<string>>,
  ownFolders: Map<string, OwnFolders>,
): Promise<TriageInput[]> {
  const heads = await headsByThread(candidates.map((row) => ({ accountId: row.account_id, threadId: row.id })));
  const talks = new Map<string, ThreadTalk>();
  const wanted = new Map<string, string[]>();
  for (const row of candidates) {
    const key = triageKey(row.account_id, row.id);
    const talk = readThreadTalk(
      heads.get(key) ?? [],
      ownAddresses.get(row.account_id),
      ownFolders.get(row.account_id),
      row.has_draft === 1,
    );
    talks.set(key, talk);
    if (talk.received) wanted.set(row.account_id, [...(wanted.get(row.account_id) ?? []), talk.received.id]);
  }
  const messages = new Map<string, DbMessage>();
  for (const [accountId, ids] of wanted) {
    for (const message of await getMessagesByIds(accountId, ids)) messages.set(triageKey(accountId, message.id), message);
  }

  return candidates.map((row) => {
    const talk = talks.get(triageKey(row.account_id, row.id));
    const shown = talk?.received;
    const message = shown ? messages.get(triageKey(row.account_id, shown.id)) : undefined;
    const text = (message ? messageOwnText(message) : "") || message?.snippet || row.snippet || "";
    return {
      accountId: row.account_id,
      threadId: row.id,
      fingerprint: row.received_fingerprint,
      threadState: threadFingerprint({ messageCount: row.message_count, lastMessageAt: row.last_message_at }),
      attempts: row.attempts,
      from: senderOf(shown),
      subject: row.subject ?? "",
      date: row.received_last_at ?? row.last_message_at,
      isRead: row.is_read === 1,
      replied: talk?.replied ?? false,
      messageCount: row.message_count,
      text: oneLine(text, TRIAGE_TEXT_CHARS),
    };
  });
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** How a mail account and one of its threads are named together (thread ids are unique only per account). */
export function triageKey(accountId: string, threadId: string): string {
  return `${accountId}\u0000${threadId}`;
}

/**
 * Failed attempts that could not be written to the database (the thread was
 * deleted meanwhile, or the write itself failed): kept for this session, so
 * such a thread is still not sent over and over.
 */
const unsavedAttempts = new Map<string, number>();

function attemptKey(accountId: string, threadId: string, fingerprint: string): string {
  return `${triageKey(accountId, threadId)}\u0000${fingerprint}`;
}

/**
 * Counts one answer that had nothing usable for the thread. The count is
 * saved with the thread and its fingerprint: at `TRIAGE_MAX_ATTEMPTS` the
 * candidate query leaves the thread out until it receives a new message.
 * `giveUp` goes there at once. Returns the new count.
 */
async function noteAttempt(
  input: Pick<TriageInput, "accountId" | "threadId" | "fingerprint" | "attempts">,
  giveUp = false,
): Promise<number> {
  const key = attemptKey(input.accountId, input.threadId, input.fingerprint);
  const next = Math.max(input.attempts, unsavedAttempts.get(key) ?? 0) + 1;
  const count = giveUp ? Math.max(next, TRIAGE_MAX_ATTEMPTS) : next;
  try {
    await setAiResult(input.accountId, input.threadId, TRIAGE_ATTEMPTS_KIND, String(count), {
      fingerprint: input.fingerprint,
    });
    unsavedAttempts.delete(key);
  } catch {
    if (unsavedAttempts.size > 5000) unsavedAttempts.clear();
    unsavedAttempts.set(key, count);
  }
  return count;
}

const listeners = new Set<(entries: TriageEntry[]) => void>();

/** Called after each batch with the results just saved, so open lists can show them. */
export function onTriageResults(listener: (entries: TriageEntry[]) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True when a feature that needs the triage is on and an account can serve automatic jobs. */
export async function isTriageWanted(): Promise<boolean> {
  return (await isAiFeatureUsable("list_summaries")) || (await isAiFeatureUsable("priority_inbox"));
}

/**
 * Inbox threads that received mail in the last 14 days, newest first, whose
 * triage is missing or older than the last message received. Returns up to
 * `wanted`, and whether there are more.
 */
export async function findTriageCandidates(
  wanted: number,
  now = Date.now(),
): Promise<{ candidates: TriageCandidateRow[]; more: boolean }> {
  const since = now - TRIAGE_WINDOW_DAYS * DAY_MS;
  const givenUp = (row: TriageCandidateRow) =>
    (unsavedAttempts.get(attemptKey(row.account_id, row.id, row.received_fingerprint)) ?? 0) >= TRIAGE_MAX_ATTEMPTS;
  // One row more than wanted tells whether there are more; the threads given
  // up on in this session only (normally none) may take the place of others.
  const rows = await getTriageCandidates(since, wanted + 1 + unsavedAttempts.size, TRIAGE_MAX_ATTEMPTS);
  const open = rows.filter((row) => !givenUp(row));
  return { candidates: open.slice(0, wanted), more: open.length > wanted };
}

export interface TriageRunResult {
  /**
   * `off`: no feature needs it or no account serves automatic jobs.
   * `no_budget`: the day's limit of automatic jobs is reached.
   * `idle`: nothing to do. `done`: at least one batch was answered.
   * `failed`: the model could not be asked or gave nothing usable.
   */
  status: "off" | "no_budget" | "idle" | "done" | "failed";
  /** Threads whose triage was saved. */
  processed: number;
  /** Model calls made. */
  batches: number;
  /** Threads are still waiting: a later run will take them. */
  more: boolean;
  error?: AiErrorCode;
}

let running: Promise<TriageRunResult> | null = null;

/**
 * How many threads the model in use can take at once, learned when it says
 * a batch is too long: without it every run would offer it the same batch.
 */
let batchSize = TRIAGE_BATCH_SIZE;

// Another model may take more.
onAiConfigChanged(() => {
  batchSize = TRIAGE_BATCH_SIZE;
});

/**
 * What a failed batch says. Every step of the line counts, not only the
 * first (whose error is the one thrown): with a first account that has a
 * wrong key and a second that answers nonsense, the mail was read and paid
 * for all the same.
 * `content`: a model read the threads and gave nothing usable, or refused.
 * `size`: they were too long for it. `other`: nobody read them.
 */
function failureKind(err: unknown): "content" | "size" | "other" {
  if (!(err instanceof AiError)) return "other";
  const codes = new Set<AiErrorCode>([err.code, ...(err.attempts ?? []).map((attempt) => attempt.error)]);
  if (codes.has("BAD_RESPONSE") || codes.has("REFUSED")) return "content";
  return codes.has("CONTEXT_TOO_LONG") ? "size" : "other";
}

function inPieces<T>(items: T[], size: number): T[][] {
  const pieces: T[][] = [];
  for (let start = 0; start < items.length; start += size) pieces.push(items.slice(start, start + size));
  return pieces;
}

/** Saves what the model said about a batch and tells the open lists. */
async function saveAnswer(
  inputs: TriageInput[],
  answer: Awaited<ReturnType<typeof triageBatch>>,
  result: TriageRunResult,
): Promise<void> {
  const saved: TriageEntry[] = [];
  for (const [i, input] of inputs.entries()) {
    if (i >= answer.sent) {
      // Not shown to the model this time: it waits, at no cost.
      result.more = true;
      continue;
    }
    const triage = answer.results.get(i + 1);
    if (!triage) {
      await noteAttempt(input);
      result.more = true;
      continue;
    }
    try {
      await setAiResult(input.accountId, input.threadId, TRIAGE_KIND, triageContent(triage), {
        fingerprint: input.fingerprint,
        model: answer.model,
      });
      saved.push({
        ...triage,
        accountId: input.accountId,
        threadId: input.threadId,
        fingerprint: input.fingerprint,
        threadState: input.threadState,
      });
    } catch {
      // The thread was deleted meanwhile, or the write failed: either way
      // it must not be paid for again and again.
      await noteAttempt(input);
    }
  }
  result.processed += saved.length;
  if (saved.length > 0) for (const listener of [...listeners]) listener(saved);
}

async function run(now: number): Promise<TriageRunResult> {
  const result: TriageRunResult = { status: "idle", processed: 0, batches: 0, more: false };
  if (!(await isTriageWanted())) return { ...result, status: "off" };
  if ((await getBackgroundBudget()).remaining <= 0) return { ...result, status: "no_budget" };

  const found = await findTriageCandidates(TRIAGE_BATCH_SIZE * TRIAGE_MAX_BATCHES, now);
  if (found.candidates.length === 0) return result;
  result.more = found.more;
  const ownAddresses = await getOwnAddresses();
  const ownFolders = await getOwnFolders();

  const queue = inPieces(await buildInputs(found.candidates, ownAddresses, ownFolders), TRIAGE_BATCH_SIZE);
  /** Threads a model has read without giving anything usable, until a smaller batch settles them. */
  const unsettled = new Set<TriageInput>();
  /** Of those, the ones that failed alone: nothing else in the batch can be to blame. */
  const failedAlone = new Set<TriageInput>();
  let answered = false;
  let failures = 0;
  let lastError: AiErrorCode | undefined;

  /** Counts the run against the threads it could not settle, so they are not sent forever. */
  const settle = async () => {
    for (const input of unsettled) {
      const count = await noteAttempt(input, answered && failedAlone.has(input));
      if (count < TRIAGE_MAX_ATTEMPTS) result.more = true;
    }
  };

  for (let inputs = queue.shift(); inputs; inputs = queue.shift()) {
    if (inputs.length > batchSize) {
      queue.unshift(...inPieces(inputs, batchSize));
      continue;
    }
    if (result.batches > 0) {
      // A batch takes a while: the switches may have been turned off meanwhile.
      if (!(await isTriageWanted())) return { ...result, status: "off" };
      const brokenModel = !answered && failures >= TRIAGE_MAX_FAILURES;
      if (brokenModel || result.batches >= TRIAGE_MAX_CALLS || (await getBackgroundBudget()).remaining <= 0) {
        result.more = true;
        break;
      }
    }

    try {
      result.batches++;
      const answer = await triageBatch(inputs, now);
      answered = true;
      for (const input of inputs.slice(0, answer.sent)) unsettled.delete(input);
      await saveAnswer(inputs, answer, result);
    } catch (err) {
      const code = err instanceof AiError ? err.code : "NETWORK_ERROR";
      const kind = failureKind(err);
      if (kind === "other") {
        result.more = true;
        if (code === "NOT_CONFIGURED") return { ...result, status: "off" };
        await settle();
        return code === "DAILY_LIMIT" ? { ...result, status: "no_budget" } : { ...result, status: "failed", error: code };
      }
      failures++;
      lastError = code;
      const alone = inputs.length === 1;
      if (kind === "content" || alone) {
        for (const input of inputs) {
          unsettled.add(input);
          if (alone) failedAlone.add(input);
        }
      }
      const half = Math.ceil(inputs.length / 2);
      if (kind === "size") batchSize = half;
      // One thread can spoil the answer for all: the halves are asked again,
      // after the batches that have not had their turn yet.
      if (!alone) queue.push(...inPieces(inputs, half));
    }
  }

  await settle();
  return answered ? { ...result, status: "done" } : { ...result, status: "failed", error: lastError };
}

/**
 * One triage run: up to three batches of ten threads, one model call each
 * (more, up to `TRIAGE_MAX_CALLS`, when a batch has to be divided), within the day's budget of automatic jobs. Never throws. Only one run at
 * a time: a call made while one is going gets that run's result.
 */
export function runTriage(now = Date.now()): Promise<TriageRunResult> {
  if (running) return running;
  const current = run(now)
    .catch((err): TriageRunResult => {
      console.error("[triage] run failed:", err instanceof AiError ? err.code : err instanceof Error ? err.name : "error");
      return { status: "failed", processed: 0, batches: 0, more: true, error: "NETWORK_ERROR" };
    })
    .finally(() => {
      if (running === current) running = null;
    });
  running = current;
  return current;
}

/** Forgets the threads given up on and the run in progress (for tests). */
export function resetTriageState(): void {
  unsavedAttempts.clear();
  batchSize = TRIAGE_BATCH_SIZE;
  running = null;
}

// ---------------------------------------------------------------------------
// Reading the results
// ---------------------------------------------------------------------------

/**
 * The triage of the given threads, for those that have one still matching
 * the thread (no message was received since). Keyed by `triageKey(accountId,
 * threadId)`; `accountId` null reads across every mail account.
 */
export async function getTriageForThreads(
  accountId: string | null,
  threadIds: string[],
): Promise<Map<string, TriageEntry>> {
  const entries = new Map<string, TriageEntry>();
  for (const row of await getTriageRowsForThreads(accountId, threadIds)) {
    if (row.fingerprint !== row.received_fingerprint) continue;
    const triage = parseTriageContent(row.content);
    if (!triage) continue;
    entries.set(triageKey(row.account_id, row.thread_id), {
      ...triage,
      accountId: row.account_id,
      threadId: row.thread_id,
      fingerprint: row.fingerprint,
      threadState: threadFingerprint({ messageCount: row.message_count, lastMessageAt: row.last_message_at }),
    });
  }
  return entries;
}

/**
 * The threads that wait for the user: in the inbox, with a message received
 * in the last 7 days, judged "high", unread or not yet answered by the user
 * (a draft is not an answer), and not set aside with "Fatto" since the last
 * message received. Newest first.
 */
export async function getPriorityThreads(
  accountId: string | null,
  limit = 5,
  now = Date.now(),
  options: PriorityOptions = {},
): Promise<PriorityThread[]> {
  if (limit <= 0) return [];
  const rows = await getHighPriorityRows(accountId, now - PRIORITY_WINDOW_DAYS * DAY_MS, 100);
  if (rows.length === 0) return [];
  const ownAddresses = await getOwnAddresses();
  const ownFolders = await getOwnFolders();
  const heads = await headsByThread(rows.map((row) => ({ accountId: row.account_id, threadId: row.id })));

  const chosen: PriorityThread[] = [];
  for (const row of rows) {
    if (chosen.length === limit) break;
    if (options.exclude?.(row.account_id, row.id)) continue;
    const isRead = row.is_read === 1;
    if (options.readFilter === "unread" && isRead) continue;
    if (options.readFilter === "read" && !isRead) continue;
    const triage = parseTriageContent(row.triage_content);
    if (!triage || triage.priority !== "high") continue;
    const talk = readThreadTalk(
      heads.get(triageKey(row.account_id, row.id)) ?? [],
      ownAddresses.get(row.account_id),
      ownFolders.get(row.account_id),
      row.has_draft === 1,
    );
    if (isRead && talk.replied) continue;
    chosen.push({
      fingerprint: row.triage_fingerprint,
      triage,
      thread: {
        id: row.id,
        accountId: row.account_id,
        subject: row.subject,
        snippet: row.snippet,
        lastMessageAt: row.last_message_at ?? 0,
        messageCount: row.message_count,
        isRead,
        isStarred: row.is_starred === 1,
        isPinned: row.is_pinned === 1,
        isMuted: row.is_muted === 1,
        hasAttachments: row.has_attachments === 1,
        labelIds: [],
        fromName: row.from_name,
        fromAddress: row.from_address,
        pecStatus: row.pec_status ?? null,
      },
    });
  }

  // The reader needs each thread's labels (spam warning, actions).
  await Promise.all(
    chosen.map(async (item) => {
      item.thread.labelIds = await getThreadLabelIds(item.thread.accountId, item.thread.id);
    }),
  );
  return chosen;
}

/**
 * "Fatto": the thread leaves the "Prioritarie" section until it receives a
 * new message. `fingerprint` is the one of the `PriorityThread`.
 */
export async function dismissPriorityThread(accountId: string, threadId: string, fingerprint: string): Promise<void> {
  await setAiResult(accountId, threadId, PRIORITY_DISMISSED_KIND, "1", { fingerprint });
}
