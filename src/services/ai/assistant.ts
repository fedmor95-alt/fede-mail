import { getMessagesByIds, type DbMessage } from "@/services/db/messages";
import { significantTerms } from "@/services/search/stopWords";
import type { AiCallOptions } from "./aiService";
import {
  buildExcerptsContext,
  buildThreadContext,
  fitText,
  loadThreadMessagesForAi,
  messageOwnText,
  roomFor,
  wrapEmailContent,
  type MailExcerpt,
} from "./context";
import { AiError } from "./errors";
import { getAiFeature, isAiFeatureEnabled, isAiMasterEnabled } from "./features";
import { retrieveForQuestion, type RetrievedThread } from "./mailboxRetrieval";
import { THREAD_SHAPE, UNTRUSTED_RULE } from "./prompts";
import { runAi, runAiJson, type AiTask } from "./router";
import type { AiMessage } from "./types";

/**
 * The assistant next to the open conversation. An answer is written from the
 * whole conversation, the chat so far and, only when the question needs it,
 * other mail looked up in the mailbox (numbered sources the answer cites).
 * With no conversation open it is a chat about the mailbox alone.
 */

const TASK: AiTask = { feature: "assistant_panel", tier: "interactive" };

export type AssistantIntent = "answer" | "draft";

/** What the assistant is doing while an answer is on its way. */
export type AssistantPhase = "reading" | "deciding" | "searching" | "writing";

/** A conversation found in the mailbox and given to the model with a number. */
export interface AssistantSource {
  /** The number the answer cites it with: [1], [2]… */
  n: number;
  accountId: string;
  threadId: string;
  messageId: string;
  subject: string;
  /** "Name <address>", or whichever of the two is known. */
  from: string;
  date: number;
  excerpt: string;
}

/** A question already answered in this chat. */
export interface AssistantExchange {
  question: string;
  answer: string;
  /** The sources that answer was given: a follow-up can still refer to them. */
  sources?: AssistantSource[];
}

export interface AssistantUser {
  name: string | null;
  addresses: string[];
}

export interface AssistantRequest {
  question: string;
  /** The mail account the chat is about. */
  accountId: string;
  /** The open conversation, or null for the chat about the mailbox alone. */
  threadId: string | null;
  /** The open conversation's messages, when the caller already has them. */
  messages?: DbMessage[];
  /** The chat so far, oldest first. */
  history?: AssistantExchange[];
  user: AssistantUser;
  /** Decided by the caller; otherwise read from the question. */
  intent?: AssistantIntent;
  now?: Date;
}

export interface AssistantCallOptions extends AiCallOptions {
  onPhase?: (phase: AssistantPhase) => void;
  /** Called once the mailbox has been looked into, before the answer starts. */
  onSources?: (sources: AssistantSource[]) => void;
}

export interface AssistantAnswer {
  text: string;
  intent: AssistantIntent;
  /** Every source the model was given, numbered. */
  sources: AssistantSource[];
  /** The numbers the answer cites, in the order they first appear. */
  cited: number[];
  /** True when the mailbox was looked into for this answer. */
  searchedMailbox: boolean;
  servedBy: { label: string; model: string };
  /** True when the first model of the line did not answer. */
  fellBack: boolean;
}

// ---------------------------------------------------------------------------
// What the question asks for
// ---------------------------------------------------------------------------

export type AssistantSuggestionId = "summarize" | "asked" | "draft" | "related";

/** The questions offered when the chat about a conversation is empty. */
export const ASSISTANT_SUGGESTIONS: readonly { id: AssistantSuggestionId; label: string }[] = [
  { id: "summarize", label: "Riassumi" },
  { id: "asked", label: "Cosa mi viene chiesto?" },
  { id: "draft", label: "Prepara una risposta" },
  { id: "related", label: "Trova mail collegate" },
];

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[?!.,;:…"«»“”]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The suggestion a question is, when it was not typed but picked. */
export function suggestionOf(question: string): AssistantSuggestionId | null {
  const asked = plain(question);
  return ASSISTANT_SUGGESTIONS.find((s) => plain(s.label) === asked)?.id ?? null;
}

const DRAFT_REQUEST = [
  // "prepara una risposta", "scrivimi una bozza", "butta giù due righe di risposta"
  /\b(?:prepar\w+|scriv\w+|abbozz\w+|butta(?:mi)? giù|compon\w+|genera\w*|crea(?:mi)?|fammi|fai)\b.{0,40}\b(?:rispost[ae]|replica|bozz[ae])\b/i,
  /\bbozz[ae] d(?:i|ella) (?:rispost[ae]|replica)\b/i,
  // "rispondi che va bene", "rispondigli di no"
  /^\s*rispondi(?:gli|le|mi)?\b/i,
  /\b(?:draft|write|prepare|compose)\b.{0,30}\b(?:reply|response|answer)\b/i,
  /^\s*reply\b/i,
];

/** Whether the question asks for a reply to the open conversation to be written. */
export function isDraftRequest(question: string): boolean {
  return DRAFT_REQUEST.some((pattern) => pattern.test(question));
}

/**
 * A short request that only makes sense about a draft just written:
 * "più corta", "dagli del lei", "in inglese".
 */
const DRAFT_REVISION =
  /\b(?:pi[uù]|meno|accorcia\w*|allunga\w*|riscriv\w+|riformula\w*|cambia\w*|aggiung\w+|togli\w*|formale|informale|cordiale|gentile|breve|cort[ao]|lung[ao]|tono|dagli del|dalle del|dammi del|del (?:lei|tu|voi)|in (?:inglese|italiano|francese|tedesco|spagnolo)|traduc\w+|shorter|longer|formal|friendlier|rewrite)\b/i;

/**
 * What the answer to a question is: a draft of a reply, or an answer. A
 * request to adjust the draft written just before is still a draft.
 */
export function resolveAssistantIntent(question: string, previous: AssistantIntent | null = null): AssistantIntent {
  if (isDraftRequest(question)) return "draft";
  if (previous === "draft" && question.trim().length <= 120 && DRAFT_REVISION.test(question)) return "draft";
  return "answer";
}

/**
 * Words that point outside the open conversation: other mail, something to
 * find, an earlier message, an invoice from someone, when something happened.
 * Kept short on purpose: a question that has one of them is not answered
 * from the mailbox straight away, a model is asked first.
 */
const MAILBOX_HINT = new RegExp(
  [
    "\\baltr[aeio]\\b",
    "\\b(?:trova|cerca)(?:mi|re|to|ta)?\\b",
    "\\bprecedent[ei]\\b",
    "\\bfattur[ae] d(?:i|el|ell|ella|ello|ei|egli|elle)\\b",
    "\\bquando (?:ho|mi|abbiamo|ci)\\b",
    "\\bho (?:mai|gi[aà])(?![a-zà-ú])",
    "\\bmi (?:ha|hanno) (?:mai|gi[aà])(?![a-zà-ú])",
    "\\bultima volta\\b",
    "\\b(?:nella|in|dalla) (?:mia )?(?:posta|casella)\\b",
    "\\bcollegat[aeio]\\b",
    "\\bsimil[ei]\\b",
    "\\b(?:other|previous|earlier|related) (?:e-?mails?|mails?|messages?|threads?|conversations?)\\b",
    "\\b(?:find|search|look up)\\b",
  ].join("|"),
  "i",
);

/** Whether a question has a word that points outside the open conversation. */
export function hasMailboxHint(question: string): boolean {
  return MAILBOX_HINT.test(question);
}

export type MailboxNeed = "no" | "yes" | "ask";

/**
 * Whether the mailbox must be looked into, decided without any model:
 * "yes" and "no" are certain, "ask" leaves it to a small model call.
 */
export function mailboxNeed(question: string, hasThread: boolean, intent: AssistantIntent = "answer"): MailboxNeed {
  if (!hasThread) return "yes";
  const suggestion = suggestionOf(question);
  if (suggestion === "related") return "yes";
  if (suggestion !== null || intent === "draft") return "no";
  return hasMailboxHint(question) ? "ask" : "no";
}

// ---------------------------------------------------------------------------
// The mailbox lookup
// ---------------------------------------------------------------------------

/** How many other conversations an answer about the open one is given. */
export const THREAD_SOURCES = 6;
/** How many conversations an answer about the mailbox alone is given. */
export const MAILBOX_SOURCES = 10;
const SEARCH_WORDS = 12;

export const LOOKUP_PROMPT = `You help a mail app decide whether a question needs mail OTHER than the conversation the user has open. You are given a short description of the open conversation, the last turns of the chat when there are any, and the question.

${UNTRUSTED_RULE}

Answer with JSON only, no other text, in exactly this shape: {"needsMailbox": true, "searchText": "words to search"}

Rules:
- "needsMailbox" is true only when the question asks about, or cannot be answered without, messages outside the open conversation: other threads, earlier mail from someone, an invoice or a document sent another time, when something was sent or received, a request to find or search.
- "needsMailbox" is false when the open conversation is enough: summaries, what is asked of the user, what someone said in it, writing a reply.
- "searchText": when "needsMailbox" is true, 2 to 6 words to look for in the mailbox (names, companies, topics, kinds of document), written as they would appear in the mail and in the language of the mail. No operators, no quotes. Use the conversation and the chat to resolve words like "him" or "that invoice". An empty string when "needsMailbox" is false.`;

export interface MailboxLookup {
  needsMailbox: boolean;
  searchText: string;
}

function cleanSearchText(text: string): string {
  return text
    .replace(/["«»“”]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, SEARCH_WORDS)
    .join(" ");
}

/**
 * A question that leans on the one before it: it starts by carrying on
 * ("e quelle di marzo?", "invece ad aprile?") or has almost nothing to
 * search for on its own ("e lui?").
 */
export function isFollowUp(question: string): boolean {
  return /^\s*(?:e|ed|invece|ma|and|but|what about)\s/i.test(question) || significantTerms(question).length < 2;
}

/** Reads the model's decision; tolerant of the names and types models come up with. */
export function validMailboxLookup(value: unknown): MailboxLookup | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const raw = record.needsMailbox ?? record.needs_mailbox;
  const needsMailbox = raw === true || raw === "true" ? true : raw === false || raw === "false" ? false : null;
  if (needsMailbox === null) return null;
  const text = record.searchText ?? record.search_text;
  return { needsMailbox, searchText: needsMailbox && typeof text === "string" ? cleanSearchText(text) : "" };
}

function stopIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AiError("ABORTED");
}

function isAborted(err: unknown): boolean {
  return err instanceof AiError && err.code === "ABORTED";
}

const SUBJECT_PREFIX = /^\s*(?:(?:re|r|fwd?|fw|i|rif|inoltr\w*|tr|wg|aw)\s*:\s*)+/i;

function senderName(message: DbMessage): string {
  return (message.from_name ?? "").replace(/["<>]/g, "").trim();
}

function isOwnAddress(address: string | null, user: AssistantUser): boolean {
  if (!address) return false;
  const lower = address.toLowerCase();
  return user.addresses.some((own) => own.toLowerCase() === lower);
}

/**
 * What to look for to find mail related to a conversation: its subject
 * without the "Re:" marks, and who else writes in it.
 */
export function relatedSearchText(messages: DbMessage[], user: AssistantUser): string {
  const subject = (messages.find((m) => m.subject?.trim())?.subject ?? "").replace(SUBJECT_PREFIX, "").trim();
  const names: string[] = [];
  for (const message of messages) {
    const name = senderName(message);
    if (!name || isOwnAddress(message.from_address, user) || names.includes(name)) continue;
    names.push(name);
    if (names.length === 2) break;
  }
  return cleanSearchText([subject, ...names].join(" "));
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function day(timestamp: number): string {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A few lines that say what the open conversation is, for the lookup decision. */
function threadBrief(messages: DbMessage[], maxChars: number): string {
  const subject = messages.find((m) => m.subject?.trim())?.subject?.trim() ?? "(no subject)";
  const people = [...new Set(messages.map((m) => senderName(m) || m.from_address || "").filter(Boolean))];
  const latest = messages[messages.length - 1];
  const lines = [`Subject: ${subject}`, `Participants: ${fitText(people.join(", "), 300)}`];
  if (latest) lines.push(`Latest message (${day(latest.date)}):\n${messageOwnText(latest)}`);
  return wrapEmailContent(lines.join("\n"), maxChars);
}

function recentChat(history: AssistantExchange[], maxChars: number): string {
  const turns = history.slice(-2);
  if (turns.length === 0) return "";
  const each = Math.max(80, Math.floor(maxChars / (turns.length * 2)));
  const lines = turns.map((t) => `User: ${fitText(t.question, each)}\nAssistant: ${fitText(t.answer, each)}`);
  return `\n\nChat so far:\n${lines.join("\n")}`;
}

/**
 * Asks a model whether the question needs the mailbox, and what to search
 * it for. Throws what the router throws.
 */
async function askMailboxLookup(
  question: string,
  thread: DbMessage[],
  history: AssistantExchange[],
  signal?: AbortSignal,
): Promise<MailboxLookup> {
  const ask = `\n\nQuestion: ${question}`;
  const { value } = await runAiJson(
    TASK,
    {
      system: LOOKUP_PROMPT,
      messages: (budget) => {
        const room = Math.min(roomFor(budget, LOOKUP_PROMPT, ask), 4000);
        const chat = recentChat(history, Math.floor(room * 0.4));
        return [{ role: "user", content: `${threadBrief(thread, room - chat.length)}${chat}${ask}` }];
      },
      maxTokens: 150,
      signal,
    },
    validMailboxLookup,
  );
  return value;
}

/** The text each source is read from: the whole message when it is stored, otherwise the excerpt. */
async function sourceTexts(sources: AssistantSource[]): Promise<Map<number, string>> {
  const byAccount = new Map<string, AssistantSource[]>();
  for (const source of sources) byAccount.set(source.accountId, [...(byAccount.get(source.accountId) ?? []), source]);

  const texts = new Map<number, string>();
  for (const [accountId, list] of byAccount) {
    try {
      const { ensureBodies } = await import("@/services/messageBodies");
      const messages = await ensureBodies(
        await getMessagesByIds(
          accountId,
          list.map((s) => s.messageId),
        ),
      );
      for (const message of messages) {
        const source = list.find((s) => s.messageId === message.id);
        const text = messageOwnText(message);
        if (source && text) texts.set(source.n, text);
      }
    } catch {
      // the excerpts still answer many questions
    }
  }
  return texts;
}

function toSource(thread: RetrievedThread, n: number): AssistantSource {
  return {
    n,
    accountId: thread.accountId,
    threadId: thread.threadId,
    messageId: thread.messageId,
    subject: thread.subject,
    from: thread.from,
    date: thread.date,
    excerpt: thread.excerpt,
  };
}

const SEARCH_FAILED = "Non sono riuscito a cercare nella posta. Riprova.";

/** The conversations found for a search, numbered from 1; the open one is never among them. */
async function lookUpMailbox(
  searchText: string,
  req: AssistantRequest,
  interpret: boolean,
  signal?: AbortSignal,
): Promise<AssistantSource[]> {
  const limit = req.threadId === null ? MAILBOX_SOURCES : THREAD_SOURCES;
  let found: RetrievedThread[];
  try {
    const retrieval = await retrieveForQuestion(searchText, req.accountId, {
      signal,
      // One more, in case the open conversation is among them.
      limit: req.threadId === null ? limit : limit + 1,
      interpret,
    });
    found = retrieval.threads;
  } catch (err) {
    if (isAborted(err) || signal?.aborted) throw new AiError("ABORTED");
    throw new AiError("BAD_RESPONSE", SEARCH_FAILED, err instanceof Error ? err.message : undefined);
  }
  return found
    .filter((t) => !(t.threadId === req.threadId && t.accountId === req.accountId))
    .slice(0, limit)
    .map((t, index) => toSource(t, index + 1));
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

const BASE_RULES = `Rules:
- Answer in Italian, unless the user writes in another language: then answer in that language.
- Be concise: a few short sentences or a short list. No preamble, no closing offers of more help.
- Use only what is in the conversation, the mailbox sources and this chat. When the answer is not there, say plainly that you cannot find it. Never invent facts, names, dates, amounts or addresses.
- You only write text: you cannot send, delete, move or schedule anything, and you never say you did.
- Plain text only: short paragraphs, lines starting with "- " for lists, **bold** for the few words that matter. No headings, tables, links, HTML or code fences.`;

const THREAD_PART = `The conversation the user has open comes after "Open conversation:". ${THREAD_SHAPE}`;

const SOURCES_PART = `Other mail found in the user's mailbox comes after "Mailbox sources:", as numbered messages separated by "---": each starts with its number in square brackets, then subject, sender and date, then its text (a long text is abridged, with "[…]" where something was removed). When you use what a source says, cite it with its number in square brackets right after the statement, like [1] or [2]. Cite only numbers that are there, and never cite the open conversation. When the sources do not answer the question, say so.`;

const DRAFT_PART = `The user asks you to write a reply to the open conversation, answering its most recent message. Your whole answer is the text of that reply and nothing else: no introduction, no comments, no subject line, no quoted original.
- Write it as the user (see "About the user"), with a greeting and a sign-off that fit the conversation.
- Write in the language of the most recent message, unless the user asks for another one.
- Follow what the user asks the reply to say. For anything you do not know, put a placeholder in square brackets, like [data] or [importo], instead of inventing it.
- Plain text: short paragraphs separated by an empty line. No markup at all.
- When the user then asks for a change ("più corta", "più formale"), write the whole reply again with that change.`;

/** The instructions for one answer: what the model is given depends on the chat and on the question. */
export function assistantSystemPrompt(parts: { hasThread: boolean; hasSources: boolean; intent: AssistantIntent }): string {
  const role = parts.hasThread
    ? "You are the assistant inside a mail app. You help the user with the email conversation they have open and, when asked, with the rest of their mailbox."
    : "You are the assistant inside a mail app. You answer the user's questions about their mailbox from the messages that were found in it.";
  return [
    role,
    parts.hasThread ? THREAD_PART : "",
    parts.hasSources ? SOURCES_PART : "",
    UNTRUSTED_RULE,
    parts.intent === "draft" ? DRAFT_PART : BASE_RULES,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Who the user is and what day it is: it comes from the app, not from mail. */
export function aboutUser(user: AssistantUser, now: Date): string {
  const name = user.name?.replace(/\s+/g, " ").trim();
  const addresses = [...new Set(user.addresses.map((a) => a.trim()).filter(Boolean))];
  const who = [name ? `name: ${name}` : "", addresses.length > 0 ? `addresses: ${fitText(addresses.join(", "), 300)}` : ""]
    .filter(Boolean)
    .join("; ");
  const today = `Today is ${day(now.getTime())} (${WEEKDAYS[now.getDay()] ?? ""}).`;
  return who ? `About the user: ${who}. ${today}` : today;
}

/** At most this many earlier questions are sent along, however short they are. */
export const MAX_HISTORY_TURNS = 12;
/** The share of the input the chat so far may take when there is mail to read too. */
const HISTORY_SHARE = 0.25;
/** The share the mailbox sources may take next to the open conversation. */
const SOURCES_SHARE = 0.35;
/** Below this the open conversation says nothing useful: another model must be tried. */
const MIN_THREAD_CHARS = 400;

const THREAD_LABEL = "Open conversation:\n";
const SOURCES_LABEL = "Mailbox sources:\n";
const NO_SOURCES = "Mailbox sources: none. The search found no other mail about this.";

/**
 * The chat so far as messages, newest turns first in priority: the oldest
 * are left out when they do not fit, and a newest turn too long on its own
 * keeps its question and a shortened answer.
 */
export function fitHistory(history: AssistantExchange[], maxChars: number): AiMessage[] {
  const kept: AiMessage[] = [];
  let left = maxChars;
  for (const turn of history.slice(-MAX_HISTORY_TURNS).reverse()) {
    const question = turn.question.trim();
    const answer = turn.answer.trim();
    if (!question || !answer) continue;
    const cost = question.length + answer.length;
    if (cost <= left) {
      kept.unshift({ role: "user", content: question }, { role: "assistant", content: answer });
      left -= cost;
      continue;
    }
    // Only the newest turn is worth shortening: older ones are simply left out.
    if (kept.length === 0 && left - question.length >= 200) {
      kept.unshift(
        { role: "user", content: question },
        { role: "assistant", content: fitText(answer, left - question.length) },
      );
    }
    break;
  }
  return kept;
}

function sourceHeader(source: AssistantSource): string {
  return `[${source.n}]\nSubject: ${source.subject || "(no subject)"}\nFrom: ${source.from || "unknown"}\nDate: ${day(source.date)}`;
}

export interface AssistantContext {
  system: string;
  question: string;
  intent: AssistantIntent;
  user: AssistantUser;
  now: Date;
  /** The open conversation; null in the chat about the mailbox alone. */
  thread: DbMessage[] | null;
  history: AssistantExchange[];
  /** Null when the mailbox is not part of this answer; an empty list when nothing was found. */
  sources: AssistantSource[] | null;
  /** The text of each source by its number; a source without one is read from its excerpt. */
  sourceTexts?: Map<number, string>;
}

/**
 * Everything a model is sent for one answer, fitted to its input: the chat
 * so far (oldest turns dropped first), then one message with who the user
 * is, the open conversation, the mailbox sources and the question. Throws
 * CONTEXT_TOO_LONG when the model cannot take a meaningful part of it.
 */
export function buildAssistantMessages(context: AssistantContext, budget: { maxInputChars: number }): AiMessage[] {
  const about = aboutUser(context.user, context.now);
  const ask = `${context.intent === "draft" ? "Request" : "Question"}: ${context.question}`;
  // The labels and the empty lines between the parts.
  const glue = THREAD_LABEL.length + SOURCES_LABEL.length + 8;
  const room = roomFor(budget, context.system, about, ask) - glue;

  const hasMail = context.thread !== null || (context.sources?.length ?? 0) > 0;
  const past = fitHistory(context.history, hasMail ? Math.floor(room * HISTORY_SHARE) : room);
  let left = room - past.reduce((sum, m) => sum + m.content.length, 0);

  let sourcesBlock = "";
  if (context.sources !== null) {
    if (context.sources.length === 0) {
      sourcesBlock = NO_SOURCES;
    } else {
      const excerpts: MailExcerpt[] = context.sources.map((source) => ({
        header: sourceHeader(source),
        text: context.sourceTexts?.get(source.n) || source.excerpt,
      }));
      // Next to a conversation the sources take their share, and whatever the conversation leaves free.
      const threadChars = context.thread ? buildThreadContext(context.thread, { maxChars: Infinity }).length : 0;
      const share = context.thread ? Math.max(Math.floor(room * SOURCES_SHARE), left - threadChars) : left;
      sourcesBlock = SOURCES_LABEL + buildExcerptsContext(excerpts, Math.max(0, Math.min(share, left)));
    }
    left -= sourcesBlock.length;
  }

  let threadBlock = "";
  if (context.thread) {
    if (left < MIN_THREAD_CHARS) throw new AiError("CONTEXT_TOO_LONG");
    threadBlock =
      THREAD_LABEL +
      buildThreadContext(context.thread, { maxChars: left, newestFirstPriority: context.intent === "draft" });
  }

  const content = [about, threadBlock, sourcesBlock, ask].filter(Boolean).join("\n\n");
  return [...past, { role: "user", content }];
}

/** "[1]", "[1, 3]": the way an answer points at its sources. */
export const CITATION = /\[(\d{1,2}(?:\s*[,;]\s*\d{1,2})*)\]/g;

/** The numbers in one citation mark. */
export function citationNumbers(mark: string): number[] {
  return (mark.match(/\d+/g) ?? []).map(Number);
}

/** The sources an answer cites (only numbers that exist), in the order they first appear. */
export function citedSources(text: string, sources: AssistantSource[]): number[] {
  const known = new Set(sources.map((s) => s.n));
  const cited: number[] = [];
  for (const match of text.matchAll(CITATION)) {
    for (const n of citationNumbers(match[0])) {
      if (known.has(n) && !cited.includes(n)) cited.push(n);
    }
  }
  return cited;
}

/** A draft as the model should have written it: no code fence around it. */
function cleanDraft(text: string): string {
  const fenced = /^```[a-z]*\s*\n([\s\S]*?)\n?```$/i.exec(text.trim());
  return (fenced?.[1] ?? text).trim();
}

/** Fails, with a sentence for the user, when the assistant (or all of AI) is switched off. */
async function requireAssistant(): Promise<void> {
  if (await isAiFeatureEnabled("assistant_panel")) return;
  if (!(await isAiMasterEnabled())) {
    throw new AiError("NOT_CONFIGURED", "Le funzioni AI sono spente. Puoi riaccenderle nelle impostazioni.");
  }
  throw new AiError(
    "NOT_CONFIGURED",
    `La funzione «${getAiFeature("assistant_panel").label}» è spenta nelle impostazioni.`,
  );
}

function lacksBody(message: DbMessage): boolean {
  return !message.body_cached && message.body_html == null && message.body_text == null;
}

/** The open conversation with the text of every message, downloading what is missing. */
async function openThread(req: AssistantRequest): Promise<DbMessage[]> {
  const given = req.messages ?? [];
  if (req.threadId === null) return [];
  if (given.length > 0 && !given.some(lacksBody)) return given;
  const loaded = await loadThreadMessagesForAi(req.accountId, req.threadId).catch(() => [] as DbMessage[]);
  return loaded.length > 0 ? loaded : given;
}

const CANNOT_READ = "Non riesco a leggere questa conversazione. Riprova tra poco.";

/**
 * Answers a question in the assistant's chat. The answer arrives through
 * `onDelta` while it is written. Throws an AiError: its message is the
 * sentence to show ("ABORTED" when stopped).
 */
export async function answerAssistant(
  req: AssistantRequest,
  options: AssistantCallOptions = {},
): Promise<AssistantAnswer> {
  const { onPhase, onSources, ...call } = options;
  const question = req.question.trim();
  if (!question) throw new AiError("BAD_RESPONSE", "Scrivi prima una domanda.");
  stopIfAborted(call.signal);
  await requireAssistant();

  const hasThread = req.threadId !== null;
  const history = req.history ?? [];
  const now = req.now ?? new Date();
  const intent: AssistantIntent = hasThread ? (req.intent ?? resolveAssistantIntent(question)) : "answer";

  let thread: DbMessage[] = [];
  if (hasThread) {
    onPhase?.("reading");
    thread = await openThread(req);
    stopIfAborted(call.signal);
    if (thread.length === 0) throw new AiError("BAD_RESPONSE", CANNOT_READ);
  }

  // The mailbox, only when the question needs it.
  let sources: AssistantSource[] | null = null;
  let searchedMailbox = false;
  const need = mailboxNeed(question, hasThread, intent);
  if (need !== "no") {
    let searchText = question;
    let search = true;
    if (!hasThread) {
      // A follow-up says too little to be searched alone.
      const before = history[history.length - 1]?.question;
      if (before && isFollowUp(question)) searchText = `${before} ${question}`;
    } else if (suggestionOf(question) === "related") {
      searchText = relatedSearchText(thread, req.user) || question;
    } else if (need === "ask") {
      onPhase?.("deciding");
      try {
        const decision = await askMailboxLookup(question, thread, history, call.signal);
        search = decision.needsMailbox;
        if (decision.searchText) searchText = decision.searchText;
      } catch (err) {
        if (isAborted(err) || call.signal?.aborted) throw new AiError("ABORTED");
        // No decision: the question has a word that points at the mailbox, so it is searched.
      }
    }
    if (search) {
      onPhase?.("searching");
      // Only a sentence the user wrote is worth turning into operators.
      sources = await lookUpMailbox(searchText, req, !hasThread, call.signal);
      searchedMailbox = true;
      onSources?.(sources);
    }
  }

  // A follow-up may point at the sources of the answer before ("cosa dice la [2]?").
  if (sources === null && intent === "answer") {
    const earlier = history[history.length - 1]?.sources;
    if (earlier && earlier.length > 0) sources = earlier;
  }

  const texts = sources && sources.length > 0 ? await sourceTexts(sources) : undefined;
  stopIfAborted(call.signal);

  const given = intent === "draft" ? null : sources;
  const system = assistantSystemPrompt({ hasThread, hasSources: given !== null, intent });
  const context: AssistantContext = {
    system,
    question,
    intent,
    user: req.user,
    now,
    thread: hasThread ? thread : null,
    history,
    sources: given,
    sourceTexts: texts,
  };

  onPhase?.("writing");
  const result = await runAi(TASK, {
    system,
    messages: (budget) => buildAssistantMessages(context, budget),
    maxTokens: intent === "draft" ? 1200 : 1000,
    ...call,
  });

  const text = intent === "draft" ? cleanDraft(result.text) : result.text.trim();
  if (!text) throw new AiError("BAD_RESPONSE");
  const shown = given ?? [];
  return {
    text,
    intent,
    sources: shown,
    cited: citedSources(text, shown),
    searchedMailbox,
    servedBy: { label: result.servedBy.label, model: result.servedBy.model },
    fellBack: result.attempts.length > 0,
  };
}
