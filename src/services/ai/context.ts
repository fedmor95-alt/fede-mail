import type { DbMessage } from "@/services/db/messages";
import { AiError } from "./errors";

/**
 * What a model is given to read. Everything that comes from a mailbox goes
 * through here: it is reduced to the text the sender actually wrote, fitted
 * to the step's budget without cutting blindly, and wrapped in
 * <email_content> so the prompt can tell the model to treat it as data.
 */

const OPEN = "<email_content>\n";
const CLOSE = "\n</email_content>";
const SEPARATOR = "\n---\n";
const CUT_MARK = "\n[…]\n";
const SHORTENED_NOTE = "[Note: long thread, shortened to fit. Some messages are abridged or left out.]\n";
const EXCERPTS_SHORTENED_NOTE = "[Note: shortened to fit. Some messages are abridged or left out.]\n";
/** Below this a shortened body says nothing useful: it is left out instead. */
const MIN_BODY_CHARS = 80;

// ---------------------------------------------------------------------------
// HTML to text
// ---------------------------------------------------------------------------

const SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "HEAD", "TITLE", "NOSCRIPT", "TEMPLATE", "SVG", "IFRAME", "OBJECT"]);
const BLOCK_TAGS = new Set([
  "P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "ASIDE", "MAIN", "NAV",
  "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "TABLE", "TR", "PRE", "HR", "ADDRESS", "FIGURE",
]);

function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00a0\u200b\u200c\u200d\ufeff]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Text the sender keeps from the reader's eyes: a mail can carry, unseen,
 * words written for the model instead of for the person.
 */
function isHidden(element: Element): boolean {
  if (element.hasAttribute("hidden")) return true;
  const style = (element.getAttribute("style") ?? "").toLowerCase().replace(/\s+/g, "");
  if (!style) return false;
  return /(?:^|;)(?:display:none|visibility:(?:hidden|collapse)|mso-hide:all|font-size:0(?:\.0+)?(?:px|pt|em|rem|%)?(?=!|;|$)|opacity:0(?:\.0+)?(?=!|;|$))/.test(
    style,
  );
}

function renderNode(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    out.push((node.nodeValue ?? "").replace(/\s+/g, " "));
    return;
  }
  if (node.nodeType !== 1) return;
  const element = node as Element;
  const tag = element.tagName.toUpperCase();
  if (SKIPPED_TAGS.has(tag) || isHidden(element)) return;
  if (tag === "BR") {
    out.push("\n");
    return;
  }
  if (tag === "BLOCKQUOTE") {
    // Quoted mail keeps the ">" marks plain-text mail uses, so the same
    // quote stripping works on both.
    const inner: string[] = [];
    for (const child of Array.from(element.childNodes)) renderNode(child, inner);
    const quoted = tidy(inner.join(""))
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    out.push(`\n${quoted}\n`);
    return;
  }
  const block = BLOCK_TAGS.has(tag);
  if (block) out.push("\n");
  for (const child of Array.from(element.childNodes)) renderNode(child, out);
  if (tag === "TD" || tag === "TH") out.push(" ");
  if (block) out.push("\n");
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

/** The readable text of an HTML message: no markup, scripts, styles or tracking. */
export function htmlToPlainText(html: string): string {
  if (!html) return "";
  if (typeof DOMParser === "undefined") {
    // No DOM (plain Node): a rougher conversion that still drops the markup.
    const rough = html
      .replace(/<(script|style|head|title|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6]|table|ul|ol|pre)>/gi, "\n")
      .replace(/<[^>]+>/g, "");
    return tidy(decodeBasicEntities(rough));
  }
  // A parsed document is inert: nothing in it runs or loads.
  const doc = new DOMParser().parseFromString(html, "text/html");
  const out: string[] = [];
  renderNode(doc.body, out);
  return tidy(out.join(""));
}

// ---------------------------------------------------------------------------
// Quoted replies
// ---------------------------------------------------------------------------

/**
 * "On Mon, 3 Mar 2026 at 10:15, Mario <m@x.it> wrote:" and its Italian forms,
 * also wrapped on two lines. The line must carry a date: "Il cliente ha
 * scritto:" is something a person writes, not a mail client.
 */
const ATTRIBUTION = [
  /^On\b(?=[^\n]*\d)[^\n]{0,400}(?:\n[^\n]{0,200})?\bwrote:[ \t]*$/m,
  /^Il(?: giorno)?\b(?=[^\n]*\d)[^\n]{0,400}(?:\n[^\n]{0,200})?\bha scritto:[ \t]*$/m,
];

/** Outlook's line above a quoted message: everything below it is the old message. */
const ORIGINAL_MESSAGE = /^[ \t]*-{2,}[ \t]*(?:Original Message|Messaggio originale)[ \t]*-{2,}[ \t]*$/im;

/**
 * The line a mail client puts above a message it forwards (Gmail, Apple Mail,
 * Thunderbird, Yahoo; English and Italian). Apple Mail quotes the forwarded
 * message, so the line may carry ">" marks.
 */
const FORWARD_MARKER =
  /^[ \t>]*(?:-{2,}[ \t]*(?:Forwarded message|Messaggio inoltrato)[ \t]*-{2,}|(?:Begin forwarded message|Inizio messaggio inoltrato):)[ \t]*$/im;

/** "Fwd:", "Fw:", Outlook's Italian "I:", "Inoltro:" and the French and German forms. */
const FORWARD_SUBJECT = /^\s*(?:fwd?|i|inoltr\w*|tr|wg)\s*:/i;

/** Whether a subject says the message forwards another one (a reply to a forward starts with "Re:"). */
export function isForwardSubject(subject: string | null | undefined): boolean {
  return !!subject && FORWARD_SUBJECT.test(subject);
}

const HEADER_FROM = /^[ \t]*(?:From|Da):[ \t]*\S/i;
const HEADER_DATE = /^[ \t]*(?:Sent|Inviato|Date|Data):[^\n]*\d/i;
const HEADER_SUBJECT = /^[ \t]*(?:Subject|Oggetto):/i;
const SEPARATOR_LINE = /^[ \t]*[_-]{5,}[ \t]*$/;

/**
 * Where the header block Outlook puts above a quoted message starts
 * ("From: … Sent: … To: … Subject: …", also in Italian), or -1. A lone
 * "Da: lunedì" in ordinary text is not one: the block must also carry a date
 * line and a subject line, or follow a separator line and carry one of them.
 */
export function findQuotedHeaderBlock(text: string): number {
  const lines = text.split("\n");
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }

  for (let i = 0; i < lines.length; i++) {
    if (!HEADER_FROM.test(lines[i] ?? "")) continue;

    let hasDate = false;
    let hasSubject = false;
    // Header lines are consecutive; long recipient lists wrap, so a few more are read.
    for (let j = i + 1; j < lines.length && j <= i + 8; j++) {
      const line = lines[j] ?? "";
      if (line.trim() === "") break;
      if (HEADER_DATE.test(line)) hasDate = true;
      if (HEADER_SUBJECT.test(line)) hasSubject = true;
    }

    let above = i - 1;
    while (above >= 0 && (lines[above] ?? "").trim() === "") above--;
    const separated = above >= 0 && SEPARATOR_LINE.test(lines[above] ?? "");

    if (hasDate && hasSubject) return offsets[separated ? above : i] ?? -1;
    if (separated && (hasDate || hasSubject)) return offsets[above] ?? -1;
  }
  return -1;
}

function isQuoteLine(line: string): boolean {
  return /^[ \t]*>/.test(line);
}

/**
 * Removes the older messages a mail client pasted below (or interleaved
 * with) a reply. `history` says whether any sign of a quoted reply was found.
 */
function stripReplyHistory(text: string): { text: string; history: boolean } {
  let own = text;
  let history = false;

  const originalMessage = ORIGINAL_MESSAGE.exec(own);
  if (originalMessage) {
    own = own.slice(0, originalMessage.index);
    history = true;
  }

  const headerBlock = findQuotedHeaderBlock(own);
  if (headerBlock !== -1) {
    own = own.slice(0, headerBlock);
    history = true;
  }

  for (const pattern of ATTRIBUTION) {
    const match = pattern.exec(own);
    if (!match) continue;
    history = true;
    const after = own.slice(match.index + match[0].length);
    const nextLine = after.split("\n").find((line) => line.trim() !== "");
    if (nextLine === undefined || isQuoteLine(nextLine)) {
      // The quote below is marked with ">": drop only the attribution line,
      // so answers written between quoted lines survive.
      own = own.slice(0, match.index) + after;
    } else {
      own = own.slice(0, match.index);
    }
  }

  own = tidy(
    own
      .split("\n")
      .filter((line) => !isQuoteLine(line))
      .join("\n"),
  );
  return { text: own, history };
}

export interface StripQuotedReplyOptions {
  /**
   * The message forwards another one (its subject says so). Outlook forwards
   * look exactly like its replies, so without this their content would be
   * taken for quoted history.
   */
  forwarded?: boolean;
}

/**
 * The text the sender wrote, without the older messages their mail client
 * pasted below (or interleaved with) it. A forwarded message is content, not
 * history: it is kept, with whatever the sender wrote above it. If nothing
 * else is left, the message was only a quote and it is kept whole.
 */
export function stripQuotedReply(text: string, options: StripQuotedReplyOptions = {}): string {
  const original = tidy(text);
  if (!original) return "";

  const marker = FORWARD_MARKER.exec(original);
  if (marker) {
    const intro = stripReplyHistory(original.slice(0, marker.index));
    // No reply history starts before the marker: this message is the forward.
    // (Otherwise the forward is inside what a reply quoted, and goes with it.)
    if (!intro.history) {
      const forwarded = original.slice(marker.index);
      return intro.text ? `${intro.text}\n\n${forwarded}` : forwarded;
    }
  } else if (options.forwarded) {
    return original;
  }

  return stripReplyHistory(original).text || original;
}

// ---------------------------------------------------------------------------
// Fitting text to a budget
// ---------------------------------------------------------------------------

/** Moves a cut point off the middle of a surrogate pair. */
function safeCut(text: string, index: number): number {
  const code = text.charCodeAt(index - 1);
  return code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
}

/** The nearest word boundary at or before `index`, if one is close. */
function headEnd(text: string, index: number): number {
  const space = text.lastIndexOf(" ", index);
  const newline = text.lastIndexOf("\n", index);
  const boundary = Math.max(space, newline);
  return safeCut(text, boundary > index - 40 && boundary > 0 ? boundary : index);
}

function tailStart(text: string, index: number): number {
  const space = text.indexOf(" ", index);
  const newline = text.indexOf("\n", index);
  const candidates = [space, newline].filter((i) => i !== -1 && i < index + 40);
  const boundary = candidates.length > 0 ? Math.min(...candidates) + 1 : index;
  const code = text.charCodeAt(boundary);
  return code >= 0xdc00 && code <= 0xdfff ? boundary + 1 : boundary;
}

/**
 * Text shortened to at most `maxChars` by keeping its beginning and its end
 * (where mail usually says what it wants) and marking what was removed.
 */
export function fitText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const room = maxChars - CUT_MARK.length;
  if (room < 20) return maxChars >= 3 ? "[…]" : "";
  const headChars = Math.ceil(room * 0.6);
  const tailChars = room - headChars;
  const head = text.slice(0, headEnd(text, headChars)).trimEnd();
  const tail = text.slice(tailStart(text, text.length - tailChars)).trimStart();
  return `${head}${CUT_MARK}${tail}`;
}

/**
 * How many characters are left for mail content once the fixed parts of the
 * prompt are counted. Throws CONTEXT_TOO_LONG when the step cannot take a
 * meaningful amount, so the router moves to a step that can.
 */
export function roomFor(budget: { maxInputChars: number }, ...fixedParts: string[]): number {
  const fixed = fixedParts.reduce((sum, part) => sum + part.length, 0);
  const room = budget.maxInputChars - fixed;
  if (room < 400) throw new AiError("CONTEXT_TOO_LONG");
  return room;
}

/** The leading items that fit when joined with a line break (whole items only). */
export function fitLines(lines: string[], maxChars: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + 1;
    if (used + cost > maxChars) break;
    kept.push(line);
    used += cost;
  }
  return kept;
}

// ---------------------------------------------------------------------------
// The <email_content> envelope
// ---------------------------------------------------------------------------

/** Mail text cannot close (or reopen) the envelope it is put in, however the tag is spelled. */
function neutralize(text: string): string {
  return text.replace(/<(\s*\/?\s*)email_content/gi, "<$1email-content");
}

/**
 * The text of one message among others cannot pass for the start of another
 * one: a line that looks like the separator, or like the header lines each
 * message is given here, is kept readable but told apart.
 */
function neutralizeBody(text: string): string {
  return neutralize(text)
    .replace(/^[ \t]*---[ \t]*$/gm, "- - -")
    .replace(/^(?=(?:from|to|date|subject)[ \t]*:|\[message id\b)/gim, "  ");
}

/** Wraps untrusted mail text; `maxChars` (envelope included) shortens it if needed. */
export function wrapEmailContent(text: string, maxChars?: number): string {
  const safe = neutralize(text);
  if (maxChars === undefined) return `${OPEN}${safe}${CLOSE}`;
  return `${OPEN}${fitText(safe, Math.max(0, maxChars - OPEN.length - CLOSE.length))}${CLOSE}`;
}

// ---------------------------------------------------------------------------
// A whole thread
// ---------------------------------------------------------------------------

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDate(timestamp: number): string {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The message's own text: quoted history removed, HTML reduced to text. The
 * HTML comes first because it is what the reader is shown: the plain version
 * a mail also carries can say something else, and nobody would see it.
 */
export function messageOwnText(message: DbMessage): string {
  const raw = (message.body_html ? htmlToPlainText(message.body_html) : "") || message.body_text || "";
  return stripQuotedReply(raw, { forwarded: isForwardSubject(message.subject) }) || tidy(message.snippet ?? "");
}

interface Part {
  header: string;
  body: string;
}

function toPart(message: DbMessage): Part {
  const from = message.from_name
    ? `${message.from_name} <${message.from_address ?? ""}>`
    : (message.from_address ?? "unknown");
  const lines = [`From: ${neutralize(from)}`];
  if (message.to_addresses) lines.push(`To: ${neutralize(fitText(message.to_addresses, 200))}`);
  const date = formatDate(message.date);
  if (date) lines.push(`Date: ${date}`);
  return { header: lines.join("\n"), body: neutralizeBody(messageOwnText(message)) };
}

function assemble(subjectLine: string, parts: (Part | string)[], shortened: boolean): string {
  const blocks = parts.map((part) => (typeof part === "string" ? part : `${part.header}\n\n${part.body}`));
  return `${OPEN}${shortened ? SHORTENED_NOTE : ""}${subjectLine}${blocks.join(SEPARATOR)}${CLOSE}`;
}

/** Gives each body its share: short ones whole, the rest an equal part of what is left. */
function shareEvenly(lengths: number[], total: number): number[] {
  const shares = new Array<number>(lengths.length).fill(0);
  const order = lengths.map((_, i) => i).sort((a, b) => (lengths[a] ?? 0) - (lengths[b] ?? 0));
  let remaining = total;
  order.forEach((index, position) => {
    const share = Math.min(lengths[index] ?? 0, Math.floor(remaining / (order.length - position)));
    shares[index] = share;
    remaining -= share;
  });
  return shares;
}

function shrinkBody(body: string, allowance: number): string {
  if (body.length <= allowance) return body;
  return allowance < MIN_BODY_CHARS ? "[…]" : fitText(body, allowance);
}

export interface ThreadContextOptions {
  /** Hard ceiling for the returned text, envelope included. */
  maxChars: number;
  /**
   * When the thread does not fit: by default the first and the newest
   * message stay whole and the ones in between share what is left equally
   * (right for a summary). With this flag the space goes to the newest
   * messages first (right for writing a reply).
   */
  newestFirstPriority?: boolean;
}

/**
 * A thread as text for a model: the subject, then every message with who
 * wrote it, to whom and when, and only its own text. Never longer than
 * `maxChars`, and the closing delimiter is always intact.
 */
export function buildThreadContext(messages: DbMessage[], options: ThreadContextOptions): string {
  const { maxChars, newestFirstPriority = false } = options;
  const subject = messages.find((m) => m.subject?.trim())?.subject?.trim();
  const subjectLine = `Subject: ${neutralize(subject ?? "(no subject)")}\n\n`;
  const parts = messages.map(toPart);

  const whole = assemble(subjectLine, parts, false);
  if (whole.length <= maxChars) return whole;

  // Too many messages for their headers alone: leave out the oldest ones in
  // the middle, keeping the first and the most recent.
  let kept: (Part | string)[] = parts;
  const overhead = (list: (Part | string)[]) =>
    OPEN.length + CLOSE.length + SHORTENED_NOTE.length + subjectLine.length +
    list.reduce((sum, p) => sum + (typeof p === "string" ? p.length : p.header.length + 2), 0) +
    SEPARATOR.length * Math.max(0, list.length - 1);
  let omitted = 0;
  while (parts.length - omitted > 2 && overhead(kept) + (parts.length - omitted) * MIN_BODY_CHARS > maxChars) {
    omitted++;
    const first = parts[0];
    kept = [
      ...(first ? [first] : []),
      `[${omitted} earlier ${omitted === 1 ? "message" : "messages"} left out]`,
      ...parts.slice(1 + omitted),
    ];
  }

  const bodies = kept.filter((p): p is Part => typeof p !== "string");
  const lengths = bodies.map((p) => p.body.length);
  const budget = Math.max(0, maxChars - overhead(kept));
  const shares = new Array<number>(bodies.length).fill(0);
  const last = bodies.length - 1;

  if (bodies.length <= 2) {
    // Nothing in between: the newest message matters most.
    const newest = Math.min(lengths[last] ?? 0, Math.max(budget - (last > 0 ? (lengths[0] ?? 0) : 0), Math.floor(budget * 0.6)));
    shares[last] = Math.min(newest, budget);
    if (last > 0) shares[0] = Math.min(lengths[0] ?? 0, budget - (shares[last] ?? 0));
  } else {
    const firstLength = lengths[0] ?? 0;
    const lastLength = lengths[last] ?? 0;
    if (firstLength + lastLength > budget) {
      shares[last] = Math.min(lastLength, Math.max(budget - firstLength, Math.floor(budget * 0.6)));
      shares[0] = Math.min(firstLength, budget - (shares[last] ?? 0));
    } else {
      shares[0] = firstLength;
      shares[last] = lastLength;
      let remaining = budget - firstLength - lastLength;
      const middle = lengths.slice(1, last);
      if (newestFirstPriority) {
        for (let i = last - 1; i >= 1; i--) {
          const share = Math.min(lengths[i] ?? 0, remaining);
          shares[i] = share;
          remaining -= share;
        }
      } else {
        shareEvenly(middle, remaining).forEach((share, i) => {
          shares[i + 1] = share;
        });
      }
    }
  }

  let bodyIndex = 0;
  const fitted = kept.map((part) => {
    if (typeof part === "string") return part;
    const allowance = shares[bodyIndex++] ?? 0;
    return { header: part.header, body: shrinkBody(part.body, allowance) };
  });

  const result = assemble(subjectLine, fitted, true);
  if (result.length <= maxChars) return result;

  // Tiny budgets (placeholders and long headers add up): shorten what is
  // inside the envelope, never the envelope.
  const inner = result.slice(OPEN.length, result.length - CLOSE.length);
  return `${OPEN}${fitText(inner, Math.max(0, maxChars - OPEN.length - CLOSE.length))}${CLOSE}`;
}

/** One message out of its thread (a search hit, for instance): what identifies it, and its text. */
export interface MailExcerpt {
  /** Lines such as the message id, sender, date and subject. Never shortened. */
  header: string;
  text: string;
}

/**
 * Separate messages as text for a model, most relevant first. Never longer
 * than `maxChars`: short texts stay whole and the long ones share what is
 * left (head and tail of each); when even that is too much the last
 * messages are left out, and a note says so.
 */
export function buildExcerptsContext(excerpts: MailExcerpt[], maxChars: number): string {
  const parts: Part[] = excerpts.map((e) => ({ header: neutralize(e.header), body: neutralizeBody(tidy(e.text)) }));
  const join = (list: Part[], note: string) =>
    `${OPEN}${note}${list.map((p) => `${p.header}\n\n${p.body}`).join(SEPARATOR)}${CLOSE}`;

  const whole = join(parts, "");
  if (whole.length <= maxChars) return whole;

  const overhead = (list: Part[]) =>
    OPEN.length + CLOSE.length + EXCERPTS_SHORTENED_NOTE.length +
    list.reduce((sum, p) => sum + p.header.length + 2, 0) +
    SEPARATOR.length * Math.max(0, list.length - 1);
  let kept = parts;
  while (kept.length > 1 && overhead(kept) + kept.length * MIN_BODY_CHARS > maxChars) kept = kept.slice(0, -1);

  const shares = shareEvenly(
    kept.map((p) => p.body.length),
    Math.max(0, maxChars - overhead(kept)),
  );
  const fitted = kept.map((part, i) => ({ header: part.header, body: shrinkBody(part.body, shares[i] ?? 0) }));

  const result = join(fitted, EXCERPTS_SHORTENED_NOTE);
  if (result.length <= maxChars) return result;
  const inner = result.slice(OPEN.length, result.length - CLOSE.length);
  return `${OPEN}${fitText(inner, Math.max(0, maxChars - OPEN.length - CLOSE.length))}${CLOSE}`;
}

/** A thread's messages with their bodies, downloading the ones not cached yet. */
export async function loadThreadMessagesForAi(accountId: string, threadId: string): Promise<DbMessage[]> {
  const { getMessagesWithBodies } = await import("@/services/messageBodies");
  return getMessagesWithBodies(accountId, threadId);
}
