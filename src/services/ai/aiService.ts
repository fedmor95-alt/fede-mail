import type { DbMessage } from "@/services/db/messages";
import { getAiResult, saveAiResult, threadFingerprint } from "@/services/db/aiResults";
import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";
import { AiError, failedOnContent, toAiError } from "./errors";
import {
  buildExcerptsContext,
  buildThreadContext,
  fitLines,
  fitText,
  roomFor,
  wrapEmailContent,
  type MailExcerpt,
} from "./context";
import { isAiFeatureUsable } from "./features";
import { requireAiFeature } from "./requireFeature";
import { requireUsableLine, runAi, runAiJson, type AiTask } from "./router";
import { receivedMessages } from "./threadMessages";
import {
  CATEGORIZE_PROMPT,
  SMART_REPLY_PROMPT,
  ASK_INBOX_PROMPT,
  SMART_LABEL_PROMPT,
  EXTRACT_TASK_PROMPT,
} from "./prompts";

/** What a caller that shows the answer as it arrives can pass to any generating function. */
export interface AiCallOptions {
  signal?: AbortSignal;
  /** Called with each piece of text as it arrives. */
  onDelta?: (text: string) => void;
  /** The text received so far must be thrown away: another model is starting over. */
  onRestart?: () => void;
}

function interactive(feature: string): AiTask {
  return { feature, tier: "interactive" };
}

function background(feature: string): AiTask {
  return { feature, tier: "background" };
}

/** What a model may put in a message: the shape of the text, nothing that points or loads from elsewhere. */
const KEPT_TAGS = new Set([
  "P", "BR", "DIV", "SPAN", "UL", "OL", "LI", "H1", "H2", "H3", "H4", "H5", "H6",
  "STRONG", "EM", "B", "I", "U", "S", "BLOCKQUOTE", "PRE", "CODE", "HR",
  "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "TD", "TH",
]);

/**
 * Leaves only text and its formatting. A link is replaced by its words: its
 * address may come from the mail the model read, and in a draft it would
 * hide behind words that look like the user's own. Pictures and anything
 * else that would be fetched are dropped, and so are all attributes.
 */
function keepTextOnly(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of [...doc.body.querySelectorAll("*")]) {
    if (!KEPT_TAGS.has(el.tagName)) {
      el.replaceWith(...el.childNodes);
      continue;
    }
    for (const { name } of [...el.attributes]) {
      if (name !== "colspan" && name !== "rowspan") el.removeAttribute(name);
    }
  }
  return doc.body.innerHTML;
}

/**
 * A model's answer as HTML fit for the editor: code fences removed, plain
 * text turned into paragraphs, and everything passed through the sanitizer
 * and stripped of links (the answer is shaped by mail written by strangers).
 */
export function asEmailHtml(answer: string): string {
  let text = answer.trim();
  const fenced = /^```(?:html)?\s*\n([\s\S]*?)\n?```$/i.exec(text);
  if (fenced?.[1] !== undefined) text = fenced[1].trim();

  if (!/<(p|br|div|ul|ol|li|h[1-6]|table|blockquote|span|strong|em|b|i|a)\b/i.test(text)) {
    text = text
      .split(/\n{2,}/)
      .map((paragraph) => `<p>${escapeHtml(paragraph.trim()).replace(/\n/g, "<br>")}</p>`)
      .join("");
  }
  return keepTextOnly(sanitizeHtml(text));
}

const MAX_SMART_REPLY_CHARS = 300;

/**
 * Reads `{"replies": [...]}` (what the prompt asks for) or a bare list (what
 * was saved before, and what some models write). An empty list is an answer:
 * there is nothing to suggest.
 */
function asSmartReplies(value: unknown): string[] | null {
  const list =
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).replies : value;
  if (!Array.isArray(list)) return null;
  if (list.length === 0) return [];
  const replies = list
    .filter((item): item is string => typeof item === "string")
    .map((reply) => reply.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim())
    .filter((reply) => reply.length > 0 && reply.length <= MAX_SMART_REPLY_CHARS);
  return replies.length > 0 ? replies.slice(0, 3) : null;
}

/** A short answer to the latest message needs the latest messages, not the whole conversation. */
export const SMART_REPLY_INPUT_CHARS = 4000;

/** The replies answer what was received: what the user writes in the thread does not change them. */
async function smartRepliesFingerprint(accountId: string, messages: DbMessage[]): Promise<string> {
  return threadFingerprint(await receivedMessages(accountId, messages));
}

/** The replies saved for the thread as it is now (none, when there was nothing to suggest), or null. Asks no model. */
export async function getSavedSmartReplies(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
): Promise<string[] | null> {
  const fingerprint = await smartRepliesFingerprint(accountId, messages);
  const cached = await getAiResult(accountId, threadId, "smart_replies", "", fingerprint);
  if (!cached) return null;
  try {
    return asSmartReplies(JSON.parse(cached.content));
  } catch {
    return null; // unreadable: they can be generated again
  }
}

/**
 * Up to three short replies to the latest message (fewer when the model
 * gave fewer usable ones, none when it had nothing to suggest). `automatic`
 * says that nobody asked for them: they then count in the day's automatic
 * jobs, and a conversation no model can answer is not tried again each time
 * it is opened.
 */
export async function generateSmartReplies(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  options: Pick<AiCallOptions, "signal"> & { automatic?: boolean } = {},
): Promise<string[]> {
  const saved = await getSavedSmartReplies(threadId, accountId, messages);
  if (saved) return saved;
  const fingerprint = await smartRepliesFingerprint(accountId, messages);

  await requireAiFeature("smart_replies");
  const { value: replies, servedBy } = await runAiJson(
    { ...interactive("smart_replies"), ...(options.automatic ? { automatic: true } : {}) },
    {
      system: SMART_REPLY_PROMPT,
      messages: (budget) => [
        {
          role: "user",
          content: buildThreadContext(messages, {
            maxChars: Math.min(SMART_REPLY_INPUT_CHARS, roomFor(budget, SMART_REPLY_PROMPT)),
            newestFirstPriority: true,
          }),
        },
      ],
      maxTokens: 300,
      signal: options.signal,
    },
    asSmartReplies,
  ).catch(async (err: unknown) => {
    if (options.automatic && failedOnContent(err)) {
      await saveAiResult(accountId, threadId, "smart_replies", "[]", { fingerprint });
    }
    throw err;
  });

  await saveAiResult(accountId, threadId, "smart_replies", JSON.stringify(replies), {
    fingerprint,
    model: servedBy.model,
  });
  return replies;
}

/**
 * Answers a question from the given mail: the messages themselves (preferred:
 * each is fitted to the model's input), or plain text not yet wrapped.
 */
export async function askInbox(
  question: string,
  _accountId: string,
  context: string | MailExcerpt[],
  options: AiCallOptions = {},
): Promise<string> {
  const ask = `\n\nQuestion: ${question}`;
  const { text } = await runAi(interactive("ask_inbox"), {
    system: ASK_INBOX_PROMPT,
    messages: (budget) => {
      const room = roomFor(budget, ASK_INBOX_PROMPT, ask);
      const mail = typeof context === "string" ? wrapEmailContent(context, room) : buildExcerptsContext(context, room);
      return [{ role: "user", content: `${mail}${ask}` }];
    },
    maxTokens: 800,
    ...options,
  });
  return text.trim();
}

interface ThreadDigest {
  id: string;
  subject: string;
  snippet: string;
  fromAddress: string;
}

function oneLine(text: string, maxChars: number): string {
  return fitText(text.replace(/\s+/g, " ").trim(), maxChars);
}

/**
 * One line per thread, numbered from 1. The model answers with the numbers:
 * real thread ids are long, may contain ":" and are nothing a model needs.
 */
function digestLines(threads: ThreadDigest[]): string[] {
  return threads.map(
    (t, i) => `ID:${i + 1} | From:${oneLine(t.fromAddress, 120)} | Subject:${oneLine(t.subject, 200)} | ${oneLine(t.snippet, 300)}`,
  );
}

/** Reads "NUMBER:rest" lines, giving back the thread each number stands for. */
function parseNumberedLines(answer: string, threads: ThreadDigest[], sent: number): [ThreadDigest, string][] {
  const pairs: [ThreadDigest, string][] = [];
  for (const line of answer.split("\n")) {
    const match = /^\s*(?:ID\s*:\s*)?(\d+)\s*:\s*(.+?)\s*$/i.exec(line);
    if (!match) continue;
    const index = Number(match[1]) - 1;
    const thread = index >= 0 && index < sent ? threads[index] : undefined;
    if (thread && match[2]) pairs.push([thread, match[2]]);
  }
  return pairs;
}

const VALID_CATEGORIES = new Set(["Primary", "Updates", "Promotions", "Social", "Newsletters"]);

/**
 * An automatic job: runs on the background line. Threads that do not fit the
 * model's input are left for the next run: `sentIds` says which ones the
 * model was actually shown, and those need not be sent again, whether or not
 * the answer had a usable category for them.
 */
export async function categorizeThreadBatch(
  threads: ThreadDigest[],
): Promise<{ categories: Map<string, string>; sentIds: string[] }> {
  const categories = new Map<string, string>();
  if (threads.length === 0) return { categories, sentIds: [] };

  const lines = digestLines(threads);
  let sent = 0;
  const { text } = await runAi(background("auto_categorize"), {
    system: CATEGORIZE_PROMPT,
    messages: (budget) => {
      const kept = fitLines(lines, roomFor(budget, CATEGORIZE_PROMPT) - 40);
      if (kept.length === 0) throw new AiError("CONTEXT_TOO_LONG");
      sent = kept.length;
      return [{ role: "user", content: wrapEmailContent(kept.join("\n")) }];
    },
    maxTokens: 100 + threads.length * 20,
  });

  for (const [thread, category] of parseNumberedLines(text, threads, sent)) {
    if (VALID_CATEGORIES.has(category)) categories.set(thread.id, category);
  }
  return { categories, sentIds: threads.slice(0, sent).map((t) => t.id) };
}

/**
 * An automatic job: runs on the background line. Returns no assignments
 * (rather than failing) when its switch is off, no account is enabled for
 * automatic jobs or the day's limit is reached, so labels based on plain
 * criteria keep working; `onStopped` is told why. Threads that do not fit in
 * one request go in the next ones.
 */
export async function classifyThreadsBySmartLabels(
  threads: ThreadDigest[],
  labelRules: { labelId: string; description: string }[],
  onStopped?: (reason: AiError) => void,
): Promise<Map<string, string[]>> {
  const assignments = new Map<string, string[]>();
  if (threads.length === 0 || labelRules.length === 0) return assignments;
  if (!(await isAiFeatureUsable("smart_labels"))) {
    if (onStopped) {
      await requireAiFeature("smart_labels")
        .then(() => requireUsableLine("background"))
        .catch((err: unknown) => onStopped(toAiError(err)));
    }
    return assignments;
  }

  // Short stand-ins for the label ids too: the model copies them back.
  const labelByAlias = new Map(labelRules.map((rule, i) => [`L${i + 1}`, rule.labelId]));
  const labelDefs = labelRules.map((rule, i) => `LABEL_ID:L${i + 1} — ${oneLine(rule.description, 400)}`).join("\n");
  const intro = `Label definitions:\n${labelDefs}\n\nThreads:\n`;
  let rest = threads;
  while (rest.length > 0) {
    const asked = rest;
    const lines = digestLines(asked);
    let sent = 0;
    let text: string;
    try {
      ({ text } = await runAi(background("smart_labels"), {
        system: SMART_LABEL_PROMPT,
        messages: (budget) => {
          const kept = fitLines(lines, roomFor(budget, SMART_LABEL_PROMPT, intro) - 40);
          if (kept.length === 0) throw new AiError("CONTEXT_TOO_LONG");
          sent = kept.length;
          return [{ role: "user", content: `${intro}${wrapEmailContent(kept.join("\n"))}` }];
        },
        maxTokens: 100 + asked.length * 30,
        // Most mail matches no label: a model that says so with silence has answered.
        allowEmpty: true,
      }));
    } catch (err) {
      const expected = err instanceof AiError && (err.code === "NOT_CONFIGURED" || err.code === "DAILY_LIMIT");
      // What the earlier requests found is good whatever happened to this one.
      if (!expected && assignments.size === 0 && !onStopped) throw err;
      onStopped?.(toAiError(err));
      return assignments;
    }

    for (const [thread, labelsPart] of parseNumberedLines(text, asked, sent)) {
      const labelIds = labelsPart
        .split(",")
        .map((alias) => labelByAlias.get(alias.trim().toUpperCase()))
        .filter((id): id is string => id !== undefined);
      if (labelIds.length > 0) assignments.set(thread.id, [...new Set(labelIds)]);
    }
    rest = asked.slice(sent);
  }
  return assignments;
}

function asTaskDocument(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const task = value as Record<string, unknown>;
  return typeof task.title === "string" && task.title.trim() ? task : null;
}

/** The task found in a thread, as a JSON object in text (see `extractTask` for the parsed form). */
export async function extractTaskFromThread(
  _threadId: string,
  _accountId: string,
  messages: DbMessage[],
  options: Pick<AiCallOptions, "signal"> = {},
): Promise<string> {
  const { value } = await runAiJson(
    interactive("task_extraction"),
    {
      system: EXTRACT_TASK_PROMPT,
      messages: (budget) => [
        {
          role: "user",
          content: buildThreadContext(messages, {
            maxChars: roomFor(budget, EXTRACT_TASK_PROMPT),
            newestFirstPriority: true,
          }),
        },
      ],
      maxTokens: 400,
      signal: options.signal,
    },
    asTaskDocument,
  );
  return JSON.stringify(value);
}
