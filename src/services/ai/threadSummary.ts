import type { DbMessage } from "@/services/db/messages";
import { getAiResult, saveAiResult, threadFingerprint } from "@/services/db/aiResults";
import { getSetting, setSetting } from "@/services/db/settings";
import type { AiCallOptions } from "./aiService";
import { AiError } from "./errors";
import { buildThreadContext, loadThreadMessagesForAi, messageOwnText, roomFor } from "./context";
import { SUMMARIZE_PROMPT } from "./prompts";
import { runAi } from "./router";
import { withoutOpenDraft } from "./threadMessages";

/** A conversation is summarized by itself from this many messages on… */
export const LONG_THREAD_MESSAGES = 3;
/** …or when what its messages say (quotes left out) is longer than this. */
export const LONG_THREAD_CHARS = 2500;

export const SUMMARY_KIND = "summary";
export const SUMMARY_COLLAPSED_SETTING = "ai_summary_collapsed";
/** How many collapsed cards are remembered; the oldest are forgotten first. */
export const SUMMARY_COLLAPSED_MAX = 200;
/** Long enough to be worth a summary without being asked. */
export function isLongThread(messages: DbMessage[]): boolean {
  if (messages.length >= LONG_THREAD_MESSAGES) return true;
  let chars = 0;
  for (const message of messages) {
    chars += messageOwnText(message).length;
    if (chars > LONG_THREAD_CHARS) return true;
  }
  return false;
}

export interface ParsedThreadSummary {
  /** "Di cosa si parla". */
  points: string[];
  /** "Da fare": what is asked of the reader. Empty when nothing is. */
  actions: string[];
}

const POINTS_TITLE = /^di cosa si parla\b\s*[:.\-–]?\s*/i;
const ACTIONS_TITLE = /^(?:cose )?da fare\b\s*[:.\-–]?\s*/i;
const NOTHING_TO_DO = /^(?:nessun[ao]?|niente|nulla)\b.{0,40}$/i;
/** How a line that is not a point may begin: a title, or "nothing to do". */
const TITLES = ["di cosa si parla", "da fare", "cose da fare"];
const NOTHING_WORDS = ["nessuno", "nessuna", "niente", "nulla"];

function cleanLine(line: string): string {
  return line
    .replace(/^\s*#{1,6}\s*/, "")
    .replace(/^\s*(?:[-*•–·]|\d{1,2}[.)])\s+/, "")
    .replace(/\*\*|__/g, "")
    .trim();
}

/**
 * Reads the summary the model wrote (two titled lists in plain text) into
 * its lines. It works on an answer that ignored the shape (lines before any
 * title are points) and, with `partial`, on one that is still being written:
 * a last line that so far reads like the beginning of a title ("Da fa") or
 * of "nothing to do" ("Ness") is held back until it is clear what it is,
 * instead of showing up as a point and then turning into something else.
 */
export function parseThreadSummary(text: string, options: { partial?: boolean } = {}): ParsedThreadSummary {
  const points: string[] = [];
  const actions: string[] = [];
  let current = points;
  const lines = text.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    let line = cleanLine(raw);
    if (!line) continue;
    if (options.partial && index === lines.length - 1) {
      const soFar = line.toLowerCase();
      if (TITLES.some((title) => title.startsWith(soFar))) continue;
      if (current === actions && NOTHING_WORDS.some((word) => word.startsWith(soFar))) continue;
    }
    const title = POINTS_TITLE.test(line) ? POINTS_TITLE : ACTIONS_TITLE.test(line) ? ACTIONS_TITLE : null;
    if (title) {
      current = title === POINTS_TITLE ? points : actions;
      line = cleanLine(line.replace(title, ""));
      if (!line) continue;
    }
    if (current === actions && NOTHING_TO_DO.test(line)) continue;
    current.push(line);
  }
  return { points, actions };
}

export interface SavedThreadSummary {
  text: string;
  model: string | null;
  /** False when messages arrived after it was written. */
  current: boolean;
}

/** The summary saved for a thread, whether or not it still matches the messages. */
export async function readSavedThreadSummary(
  accountId: string,
  threadId: string,
  messages: DbMessage[],
): Promise<SavedThreadSummary | null> {
  const saved = await getAiResult(accountId, threadId, SUMMARY_KIND);
  if (!saved) return null;
  const fingerprint = threadFingerprint(await withoutOpenDraft(accountId, threadId, messages));
  const current = await getAiResult(accountId, threadId, SUMMARY_KIND, "", fingerprint);
  return { text: saved.content, model: saved.model, current: current !== null };
}

export interface ThreadSummaryOptions extends AiCallOptions {
  /** Write a new summary even when a valid one is saved. */
  force?: boolean;
  /**
   * Nobody clicked: the summary's own switch must be on, and the request
   * counts in the day's automatic jobs. Asked for with the button, it needs
   * only the AI to be on.
   */
  automatic?: boolean;
  /** Who reads the summary ("Name <address>"), so "Da fare" is about them. */
  reader?: string;
}

export interface ThreadSummaryResult {
  text: string;
  model: string | null;
  /** The name of the AI account that answered; null for a saved summary. */
  servedBy: string | null;
  /** True when the saved summary was returned and no model was asked. */
  cached: boolean;
}

function lacksBody(message: DbMessage): boolean {
  return !message.body_cached && message.body_html == null && message.body_text == null;
}

/**
 * Summarizes the whole conversation. The messages given are used as they
 * are when they all have their text; otherwise the thread is read again,
 * downloading what is missing. The result is saved with the thread's
 * fingerprint, and reused until a new message arrives.
 */
export async function generateThreadSummary(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  options: ThreadSummaryOptions = {},
): Promise<ThreadSummaryResult> {
  const { force = false, automatic = false, reader, ...call } = options;
  let thread = messages;
  if (messages.some(lacksBody)) {
    const loaded = await loadThreadMessagesForAi(accountId, threadId).catch(() => []);
    if (loaded.length > 0) thread = loaded;
  }
  thread = await withoutOpenDraft(accountId, threadId, thread);

  const fingerprint = threadFingerprint(thread);
  if (!force) {
    const cached = await getAiResult(accountId, threadId, SUMMARY_KIND, "", fingerprint);
    if (cached) return { text: cached.content, model: cached.model, servedBy: null, cached: true };
  }

  const who = reader?.replace(/\s+/g, " ").trim();
  // Outside the envelope: it comes from the user's own account, not from mail.
  const readerLine = who ? `\n\nThe reader is: ${who}` : "";
  const { text, servedBy } = await runAi(
    { feature: "thread_summary", tier: "interactive", ...(automatic ? { automatic } : { switches: [] }) },
    {
      system: SUMMARIZE_PROMPT,
      messages: (budget) => [
        {
          role: "user",
          content:
            buildThreadContext(thread, { maxChars: roomFor(budget, SUMMARIZE_PROMPT, readerLine) }) + readerLine,
        },
      ],
      maxTokens: 500,
      ...call,
    },
  );

  const summary = text.trim();
  if (!summary) throw new AiError("BAD_RESPONSE");
  await saveAiResult(accountId, threadId, SUMMARY_KIND, summary, { fingerprint, model: servedBy.model });
  return { text: summary, model: servedBy.model, servedBy: servedBy.label, cached: false };
}

/** The list as last read or written here: used when the settings cannot be read. */
let collapsedKeys: string[] = [];

function collapsedKey(accountId: string, threadId: string): string {
  return `${accountId}:${threadId}`;
}

/**
 * The saved list, read every time: the main window and each thread window
 * keep their own copy of this module, and a copy read once would make one
 * window write over what another has saved since.
 */
async function loadCollapsed(): Promise<string[]> {
  try {
    const saved: unknown = JSON.parse((await getSetting(SUMMARY_COLLAPSED_SETTING)) ?? "[]");
    if (Array.isArray(saved)) collapsedKeys = saved.filter((k): k is string => typeof k === "string");
  } catch {
    // unreadable: what this window last knew
  }
  return collapsedKeys;
}

/** Whether the user closed the summary card of this thread. */
export async function isSummaryCollapsed(accountId: string, threadId: string): Promise<boolean> {
  return (await loadCollapsed()).includes(collapsedKey(accountId, threadId));
}

/** Remembers the card of this thread as closed or open. */
export async function setSummaryCollapsed(accountId: string, threadId: string, collapsed: boolean): Promise<void> {
  const key = collapsedKey(accountId, threadId);
  const others = (await loadCollapsed()).filter((k) => k !== key);
  collapsedKeys = collapsed ? [...others, key].slice(-SUMMARY_COLLAPSED_MAX) : others;
  try {
    await setSetting(SUMMARY_COLLAPSED_SETTING, JSON.stringify(collapsedKeys));
  } catch {
    // remembered for this session only
  }
}

export function resetSummaryCollapsedCache(): void {
  collapsedKeys = [];
}
