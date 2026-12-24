import { setAiResult, threadFingerprint } from "@/services/db/aiResults";
import { getMessagesByIds, type DbMessage } from "@/services/db/messages";
import { getThreadLabelIds } from "@/services/db/threads";
import {
  PRIORITY_DISMISSED_KIND,
  TRIAGE_KIND,
  getHighPriorityRows,
  getMessageHeadsForThreads,
  getOwnAddresses,
  getTriageCandidatePage,
  getTriageRowsForThreads,
  type MessageHead,
  type TriageCandidateRow,
} from "@/services/db/triage";
import type { Thread } from "@/stores/threadStore";
import { fitText, messageOwnText, roomFor, wrapEmailContent } from "./context";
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
  /** `threadFingerprint({ messageCount, lastMessageAt })` of the thread when it was triaged. */
  fingerprint: string;
}

/** A thread of the "Prioritarie" section. */
export interface PriorityThread {
  thread: Thread;
  triage: ThreadTriage;
  fingerprint: string;
}

export const TRIAGE_BATCH_SIZE = 10;
export const TRIAGE_MAX_BATCHES = 3;
export const TRIAGE_WINDOW_DAYS = 14;
export const PRIORITY_WINDOW_DAYS = 7;
export const TRIAGE_SUMMARY_MAX_CHARS = 110;
/** How much of a thread's latest message the model is given. */
export const TRIAGE_TEXT_CHARS = 600;
/**
 * How many times in a session a thread is sent again when the model's answer
 * had nothing usable for it. Without a ceiling one thread the model keeps
 * skipping would cost a call at every sync.
 */
export const TRIAGE_MAX_ATTEMPTS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;
const CANDIDATE_PAGE = 200;
const CANDIDATE_MAX_PAGES = 10;
const BLOCK_SEPARATOR = "\n---\n";

const PRIORITIES: readonly TriagePriority[] = ["high", "normal", "low"];
const REASONS: readonly TriageReason[] = ["reply_needed", "deadline", "personal", "money", "none"];

export const TRIAGE_PROMPT = `You triage a user's incoming email. For each thread you write a one-line summary and judge how much it needs the user's attention.

${UNTRUSTED_RULE}

Inside the tags, threads are separated by "---". Each has: ID (a number), From, Subject, Date, State (whether the user has read it and whether the user already replied), Messages (how many the thread has) and Text (the latest message received, shortened; "[…]" marks removed text).

Answer with ONLY a JSON object of this exact shape, with one item per thread:
{"threads":[{"id":1,"summary":"...","priority":"normal","reason":"none","deadline":"YYYY-MM-DD"}]}

Rules:
- "id": the thread's ID number, exactly as given.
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
  const line = value.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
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
 * The model's answer as triage per thread number (1 to `sent`). Numbers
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
    if (!Number.isInteger(id) || id < 1 || id > sent || found.has(id)) continue;
    const triage = readTriage(item);
    if (triage) found.set(id, triage);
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
  fingerprint: string;
  from: string;
  subject: string;
  /** Milliseconds since the epoch of the thread's last message. */
  date: number | null;
  isRead: boolean;
  /** The thread's last message was written by the user. */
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
    `State: ${input.isRead ? "read" : "unread"}, ${input.replied ? "the user already replied" : "not answered by the user"}`,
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
  const blocks = inputs.map((input, i) => inputBlock(input, i + 1));
  const intro = `Today is ${localDay(now)}.\n\n`;
  let sent = 0;
  const { value, servedBy } = await runAiJson(
    { feature: "triage", tier: "background" },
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

/**
 * Turns candidate threads into what the model reads, using only what is in
 * the local database: the text of the latest message someone else wrote
 * (its body when it was downloaded, otherwise its preview), without quotes.
 */
async function buildInputs(
  candidates: TriageCandidateRow[],
  ownAddresses: Map<string, Set<string>>,
): Promise<TriageInput[]> {
  const byAccount = new Map<string, TriageCandidateRow[]>();
  for (const row of candidates) byAccount.set(row.account_id, [...(byAccount.get(row.account_id) ?? []), row]);

  const latest = new Map<string, MessageHead>();
  const latestReceived = new Map<string, MessageHead>();
  const messages = new Map<string, DbMessage>();
  for (const [accountId, rows] of byAccount) {
    const own = ownAddresses.get(accountId);
    // Heads come oldest first: the last one seen for a thread is its newest.
    for (const head of await getMessageHeadsForThreads(accountId, rows.map((r) => r.id))) {
      latest.set(triageKey(accountId, head.thread_id), head);
      if (!isOwn(head.from_address, own)) latestReceived.set(triageKey(accountId, head.thread_id), head);
    }
    const wanted = rows
      .map((r) => (latestReceived.get(triageKey(accountId, r.id)) ?? latest.get(triageKey(accountId, r.id)))?.id)
      .filter((id): id is string => id !== undefined);
    for (const message of await getMessagesByIds(accountId, wanted)) messages.set(triageKey(accountId, message.id), message);
  }

  return candidates.map((row) => {
    const key = triageKey(row.account_id, row.id);
    const newest = latest.get(key);
    const shown = latestReceived.get(key) ?? newest;
    const message = shown ? messages.get(triageKey(row.account_id, shown.id)) : undefined;
    const text = (message ? messageOwnText(message) : "") || row.snippet || "";
    return {
      accountId: row.account_id,
      threadId: row.id,
      fingerprint: threadFingerprint({ messageCount: row.message_count, lastMessageAt: row.last_message_at }),
      from: senderOf(shown),
      subject: row.subject ?? "",
      date: row.last_message_at,
      isRead: row.is_read === 1,
      replied: !!newest && isOwn(newest.from_address, ownAddresses.get(row.account_id)),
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

const attempts = new Map<string, number>();

function attemptKey(accountId: string, threadId: string, fingerprint: string): string {
  return `${triageKey(accountId, threadId)}\u0000${fingerprint}`;
}

function noteAttempt(input: Pick<TriageInput, "accountId" | "threadId" | "fingerprint">): void {
  if (attempts.size > 5000) attempts.clear();
  const key = attemptKey(input.accountId, input.threadId, input.fingerprint);
  attempts.set(key, (attempts.get(key) ?? 0) + 1);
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
 * Inbox threads of the last 14 days, newest first, whose triage is missing
 * or older than their last message. Returns up to `wanted`, and whether
 * there are more.
 */
export async function findTriageCandidates(
  wanted: number,
  now = Date.now(),
): Promise<{ candidates: TriageCandidateRow[]; more: boolean }> {
  const since = now - TRIAGE_WINDOW_DAYS * DAY_MS;
  const candidates: TriageCandidateRow[] = [];
  for (let page = 0; page < CANDIDATE_MAX_PAGES; page++) {
    const rows = await getTriageCandidatePage(since, CANDIDATE_PAGE, page * CANDIDATE_PAGE);
    for (const row of rows) {
      const fingerprint = threadFingerprint({ messageCount: row.message_count, lastMessageAt: row.last_message_at });
      if (row.triage_fingerprint === fingerprint) continue;
      if ((attempts.get(attemptKey(row.account_id, row.id, fingerprint)) ?? 0) >= TRIAGE_MAX_ATTEMPTS) continue;
      if (candidates.length === wanted) return { candidates, more: true };
      candidates.push(row);
    }
    if (rows.length < CANDIDATE_PAGE) break;
  }
  return { candidates, more: false };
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

async function run(now: number): Promise<TriageRunResult> {
  const result: TriageRunResult = { status: "idle", processed: 0, batches: 0, more: false };
  if (!(await isTriageWanted())) return { ...result, status: "off" };
  if ((await getBackgroundBudget()).remaining <= 0) return { ...result, status: "no_budget" };

  const found = await findTriageCandidates(TRIAGE_BATCH_SIZE * TRIAGE_MAX_BATCHES, now);
  if (found.candidates.length === 0) return result;
  result.more = found.more;
  const ownAddresses = await getOwnAddresses();

  for (let start = 0; start < found.candidates.length; start += TRIAGE_BATCH_SIZE) {
    if (result.batches > 0 && (await getBackgroundBudget()).remaining <= 0) {
      result.more = true;
      break;
    }
    const inputs = await buildInputs(found.candidates.slice(start, start + TRIAGE_BATCH_SIZE), ownAddresses);

    let answer: Awaited<ReturnType<typeof triageBatch>>;
    try {
      result.batches++;
      answer = await triageBatch(inputs, now);
    } catch (err) {
      result.more = true;
      if (err instanceof AiError && err.code === "QUOTA_EXCEEDED") return { ...result, status: "no_budget" };
      if (err instanceof AiError && err.code === "NOT_CONFIGURED") return { ...result, status: "off" };
      // An answer nobody could use is the threads' doing as much as the
      // model's: it counts against them, so they are not sent forever.
      if (err instanceof AiError && err.code === "BAD_RESPONSE") inputs.forEach(noteAttempt);
      return { ...result, status: "failed", error: err instanceof AiError ? err.code : "NETWORK_ERROR" };
    }

    const saved: TriageEntry[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      if (!input) continue;
      if (i >= answer.sent) {
        // Not shown to the model this time: it waits, at no cost.
        result.more = true;
        continue;
      }
      const triage = answer.results.get(i + 1);
      if (!triage) {
        noteAttempt(input);
        result.more = true;
        continue;
      }
      try {
        await setAiResult(input.accountId, input.threadId, TRIAGE_KIND, triageContent(triage), {
          fingerprint: input.fingerprint,
          model: answer.model,
        });
        saved.push({ ...triage, accountId: input.accountId, threadId: input.threadId, fingerprint: input.fingerprint });
      } catch {
        // The thread was deleted meanwhile, or the write failed: either way
        // it must not be paid for again and again.
        noteAttempt(input);
      }
    }
    result.processed += saved.length;
    result.status = "done";
    if (saved.length > 0) for (const listener of [...listeners]) listener(saved);
  }
  return result;
}

/**
 * One triage run: up to three batches of ten threads, one model call each,
 * within the day's budget of automatic jobs. Never throws. Only one run at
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
  attempts.clear();
  running = null;
}

// ---------------------------------------------------------------------------
// Reading the results
// ---------------------------------------------------------------------------

/**
 * The triage of the given threads, for those that have one still matching
 * the thread (no message arrived since). Keyed by `triageKey(accountId,
 * threadId)`; `accountId` null reads across every mail account.
 */
export async function getTriageForThreads(
  accountId: string | null,
  threadIds: string[],
): Promise<Map<string, TriageEntry>> {
  const entries = new Map<string, TriageEntry>();
  for (const row of await getTriageRowsForThreads(accountId, threadIds)) {
    const current = threadFingerprint({ messageCount: row.message_count, lastMessageAt: row.last_message_at });
    if (row.fingerprint !== current) continue;
    const triage = parseTriageContent(row.content);
    if (!triage) continue;
    entries.set(triageKey(row.account_id, row.thread_id), {
      ...triage,
      accountId: row.account_id,
      threadId: row.thread_id,
      fingerprint: row.fingerprint,
    });
  }
  return entries;
}

/**
 * The threads that wait for the user: in the inbox, with a message in the
 * last 7 days, judged "high", unread or not yet answered by the user, and
 * not set aside with "Fatto" since their last message. Newest first.
 */
export async function getPriorityThreads(
  accountId: string | null,
  limit = 5,
  now = Date.now(),
): Promise<PriorityThread[]> {
  if (limit <= 0) return [];
  const rows = await getHighPriorityRows(accountId, now - PRIORITY_WINDOW_DAYS * DAY_MS, 100);
  if (rows.length === 0) return [];
  const ownAddresses = await getOwnAddresses();

  const chosen: PriorityThread[] = [];
  for (const row of rows) {
    if (chosen.length === limit) break;
    const fingerprint = threadFingerprint({ messageCount: row.message_count, lastMessageAt: row.last_message_at });
    if (row.triage_fingerprint !== fingerprint || row.dismissed_fingerprint === fingerprint) continue;
    const triage = parseTriageContent(row.triage_content);
    if (!triage || triage.priority !== "high") continue;
    const answered = isOwn(row.from_address, ownAddresses.get(row.account_id));
    if (row.is_read === 1 && answered) continue;
    chosen.push({
      fingerprint,
      triage,
      thread: {
        id: row.id,
        accountId: row.account_id,
        subject: row.subject,
        snippet: row.snippet,
        lastMessageAt: row.last_message_at ?? 0,
        messageCount: row.message_count,
        isRead: row.is_read === 1,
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

/** "Fatto": the thread leaves the "Prioritarie" section until a new message arrives in it. */
export async function dismissPriorityThread(accountId: string, threadId: string, fingerprint: string): Promise<void> {
  await setAiResult(accountId, threadId, PRIORITY_DISMISSED_KIND, "1", { fingerprint });
}
