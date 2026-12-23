import type { DbMessage } from "@/services/db/messages";
import { getAiResult, saveAiResult, threadFingerprint } from "@/services/db/aiResults";
import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";
import { AiError } from "./errors";
import {
  buildExcerptsContext,
  buildThreadContext,
  fitLines,
  fitText,
  roomFor,
  wrapEmailContent,
  type MailExcerpt,
} from "./context";
import { resolveLine } from "./line";
import { getProviderClient } from "./providerManager";
import { accountProblem } from "./providers/registry";
import { isAiFeatureUsable } from "./features";
import { runAi, runAiJson, type AiTask } from "./router";
import {
  SUMMARIZE_PROMPT,
  COMPOSE_PROMPT,
  REPLY_PROMPT,
  IMPROVE_PROMPT,
  SHORTEN_PROMPT,
  FORMALIZE_PROMPT,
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

/**
 * A model's answer as HTML fit for the editor: code fences removed, plain
 * text turned into paragraphs, and everything passed through the sanitizer
 * (the answer is shaped by mail written by strangers).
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
  return sanitizeHtml(text);
}

export async function summarizeThread(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  options: AiCallOptions = {},
): Promise<string> {
  const fingerprint = threadFingerprint(messages);
  const cached = await getAiResult(accountId, threadId, "summary", "", fingerprint);
  if (cached) return cached.content;

  const { text, servedBy } = await runAi(interactive("thread_summary"), {
    system: SUMMARIZE_PROMPT,
    messages: (budget) => [
      { role: "user", content: buildThreadContext(messages, { maxChars: roomFor(budget, SUMMARIZE_PROMPT) }) },
    ],
    maxTokens: 400,
    ...options,
  });

  const summary = text.trim();
  await saveAiResult(accountId, threadId, "summary", summary, { fingerprint, model: servedBy.model });
  return summary;
}

export async function composeFromPrompt(instructions: string, options: AiCallOptions = {}): Promise<string> {
  const { text } = await runAi(interactive("compose"), {
    system: COMPOSE_PROMPT,
    messages: (budget) => {
      // The user's own instructions are never shortened behind their back.
      if (instructions.length > roomFor(budget, COMPOSE_PROMPT)) throw new AiError("CONTEXT_TOO_LONG");
      return [{ role: "user", content: instructions }];
    },
    maxTokens: 1500,
    ...options,
  });
  return asEmailHtml(text);
}

/**
 * A reply to a thread. `thread` is the thread's messages (preferred: quoted
 * history is removed and long threads are fitted), or already formatted
 * message texts.
 */
export async function generateReply(
  thread: DbMessage[] | string[],
  instructions?: string,
  options: AiCallOptions = {},
): Promise<string> {
  const request = instructions?.trim() ? `\n\nInstructions from the user: ${instructions.trim()}` : "";
  const { text } = await runAi(interactive("reply"), {
    system: REPLY_PROMPT,
    messages: (budget) => {
      const room = roomFor(budget, REPLY_PROMPT, request);
      const isText = (items: DbMessage[] | string[]): items is string[] => typeof items[0] === "string";
      const context = isText(thread)
        ? wrapEmailContent(thread.join("\n---\n"), room)
        : buildThreadContext(thread, { maxChars: room, newestFirstPriority: true });
      return [{ role: "user", content: `${context}${request}` }];
    },
    maxTokens: 1500,
    ...options,
  });
  return asEmailHtml(text);
}

export type TransformType = "improve" | "shorten" | "formalize";

const TRANSFORM_PROMPTS: Record<TransformType, string> = {
  improve: IMPROVE_PROMPT,
  shorten: SHORTEN_PROMPT,
  formalize: FORMALIZE_PROMPT,
};

export async function transformText(
  text: string,
  type: TransformType,
  options: AiCallOptions = {},
): Promise<string> {
  const system = TRANSFORM_PROMPTS[type];
  const { text: result } = await runAi(interactive("transform"), {
    system,
    messages: (budget) => {
      const content = wrapEmailContent(text);
      // Rewriting part of a draft would silently lose the rest of it.
      if (content.length > roomFor(budget, system)) throw new AiError("CONTEXT_TOO_LONG");
      return [{ role: "user", content }];
    },
    maxTokens: 2000,
    ...options,
  });
  return asEmailHtml(result);
}

const MAX_SMART_REPLY_CHARS = 300;

/** Reads `{"replies": [...]}` (what the prompt asks for) or a bare list (what was saved before, and what some models write). */
function asSmartReplies(value: unknown): string[] | null {
  const list =
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).replies : value;
  if (!Array.isArray(list)) return null;
  const replies = list
    .filter((item): item is string => typeof item === "string")
    .map((reply) => reply.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim())
    .filter((reply) => reply.length > 0 && reply.length <= MAX_SMART_REPLY_CHARS);
  return replies.length > 0 ? replies.slice(0, 3) : null;
}

/** One to three short replies to the latest message (fewer when the model gave fewer usable ones). */
export async function generateSmartReplies(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  options: Pick<AiCallOptions, "signal"> = {},
): Promise<string[]> {
  const fingerprint = threadFingerprint(messages);
  const cached = await getAiResult(accountId, threadId, "smart_replies", "", fingerprint);
  if (cached) {
    try {
      const replies = asSmartReplies(JSON.parse(cached.content));
      if (replies) return replies;
    } catch {
      // unreadable saved result: generate again
    }
  }

  const { value: replies, servedBy } = await runAiJson(
    interactive("smart_replies"),
    {
      system: SMART_REPLY_PROMPT,
      messages: (budget) => [
        {
          role: "user",
          content: buildThreadContext(messages, {
            maxChars: roomFor(budget, SMART_REPLY_PROMPT),
            newestFirstPriority: true,
          }),
        },
      ],
      maxTokens: 300,
      signal: options.signal,
    },
    asSmartReplies,
  );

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

/** An automatic job: runs on the background line. Threads that do not fit the model's input are left for the next run. */
export async function categorizeThreads(threads: ThreadDigest[]): Promise<Map<string, string>> {
  return (await categorizeThreadBatch(threads)).categories;
}

/**
 * Like `categorizeThreads`, and also says which threads the model was
 * actually shown (`sentIds`): those need not be sent again, whether or not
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
 * criteria keep working.
 */
export async function classifyThreadsBySmartLabels(
  threads: ThreadDigest[],
  labelRules: { labelId: string; description: string }[],
): Promise<Map<string, string[]>> {
  const assignments = new Map<string, string[]>();
  if (threads.length === 0 || labelRules.length === 0) return assignments;
  if (!(await isAiFeatureUsable("smart_labels"))) return assignments;

  // Short stand-ins for the label ids too: the model copies them back.
  const labelByAlias = new Map(labelRules.map((rule, i) => [`L${i + 1}`, rule.labelId]));
  const labelDefs = labelRules.map((rule, i) => `LABEL_ID:L${i + 1} — ${oneLine(rule.description, 400)}`).join("\n");
  const intro = `Label definitions:\n${labelDefs}\n\nThreads:\n`;
  const lines = digestLines(threads);

  let sent = 0;
  let text: string;
  try {
    ({ text } = await runAi(background("smart_labels"), {
      system: SMART_LABEL_PROMPT,
      messages: (budget) => {
        const kept = fitLines(lines, roomFor(budget, SMART_LABEL_PROMPT, intro) - 40);
        sent = kept.length;
        return [{ role: "user", content: `${intro}${wrapEmailContent(kept.join("\n"))}` }];
      },
      maxTokens: 100 + threads.length * 30,
    }));
  } catch (err) {
    if (err instanceof AiError && (err.code === "NOT_CONFIGURED" || err.code === "QUOTA_EXCEEDED")) return assignments;
    throw err;
  }

  for (const [thread, labelsPart] of parseNumberedLines(text, threads, sent)) {
    const labelIds = labelsPart
      .split(",")
      .map((alias) => labelByAlias.get(alias.trim().toUpperCase()))
      .filter((id): id is string => id !== undefined);
    if (labelIds.length > 0) assignments.set(thread.id, [...new Set(labelIds)]);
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

/** Whether the first usable step of the main line answers (a cheap check: no tokens spent). */
export async function testConnection(): Promise<boolean> {
  try {
    const step = (await resolveLine("interactive")).find((s) => accountProblem(s.account) === null);
    if (!step) return false;
    const client = await getProviderClient(step.account, step.model);
    return (await client.check()).ok;
  } catch {
    return false;
  }
}
