import { Fragment, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import { findQuotedHeaderBlock } from "@/services/ai/context";

/**
 * Which part of the document is the user's own text.
 *
 * A reply opens with the original message already in the editor. The app's
 * own quotation is a block of its own (the `quotedMessage` node, see
 * quotedMessage.ts) and so is a quote block: what is above, between and
 * below them is the user's, whatever is typed there.
 *
 * A message that carries no such block (a forwarded message, a draft written
 * by another program) is read instead: the user's text ends at the line that
 * opens the quotation ("Il 3/2/2026, 10:15, Mario <m@x.it> ha scritto:", the
 * forwarded-message line, the header block Outlook writes) or the signature.
 */

export interface DocRange {
  from: number;
  to: number;
}

export interface OwnText {
  /** The first stretch the user's own text can be in, at the top of the document: a draft is written there. */
  area: DocRange;
  /** Every stretch the user's own text can be in: above, between and below the quoted messages. */
  areas: DocRange[];
  /** What the user wrote in the first stretch that holds something, without the empty lines around it. Null when nothing is written yet. */
  text: DocRange | null;
  /** What ends the user's text, when something does. */
  endsAt: "quote" | "signature" | null;
}

const MAX_MARKER_LENGTH = 300;

/** The node the app's own quotation is parsed into. */
export const QUOTED_MESSAGE_NODE = "quotedMessage";

/**
 * "Il 3/2/2026, 10:15, Mario <m@x.it> ha scritto:" and its equivalents in the
 * mail of other programs. A sentence of the user's that happens to start and
 * end the same way ("Il 12 marzo il fornitore ha scritto:") is not one: the
 * line a program writes carries a time of day, a date in figures, or a year
 * next to an address.
 */
const ATTRIBUTION_LINES = [
  /^Il\s.*\sha scritto:$/i,
  /^On\s.*\swrote:$/i,
  /^Le\s.*\sa écrit\s?:$/i,
  /^Am\s.*\sschrieb\b.*:$/i,
  /^El\s.*\sescribió:$/i,
];
const ATTRIBUTION_TIME = /\b\d{1,2}[:.]\d{2}\b|\b\d{1,4}[./-]\d{1,2}[./-]\d{2,4}\b/;
const ATTRIBUTION_YEAR = /\b(?:19|20)\d{2}\b/;
const ATTRIBUTION_ADDRESS = /\S@\S/;

function isAttributionLine(text: string): boolean {
  if (!ATTRIBUTION_LINES.some((pattern) => pattern.test(text))) return false;
  return ATTRIBUTION_TIME.test(text) || (ATTRIBUTION_YEAR.test(text) && ATTRIBUTION_ADDRESS.test(text));
}

/** "---------- Messaggio inoltrato ---------" and the like. */
const FORWARD_LINE =
  /^-{2,}\s*(?:Messaggio inoltrato|Forwarded message|Messaggio originale|Original Message|Inoltrato|Weitergeleitete Nachricht|Message transféré)\s*-{2,}$/i;

/** The conventional delimiter ("-- "), and the lines phones and Outlook add under a message. */
const SIGNATURE_LINES = [
  /^--$/,
  /^Inviato da(?:l mio)? (?:iPhone|iPad|Outlook|Samsung|Huawei|Xiaomi|Android|dispositivo)\b/i,
  /^Sent from (?:my |Outlook)/i,
  /^(?:Get Outlook for|Scarica Outlook per) /i,
];

type MarkerKind = "quote" | "signature";

function markerOf(line: string, quotes: boolean): MarkerKind | null {
  const text = line.trim();
  if (!text || text.length > MAX_MARKER_LENGTH) return null;
  if (SIGNATURE_LINES.some((pattern) => pattern.test(text))) return "signature";
  if (quotes && (FORWARD_LINE.test(text) || isAttributionLine(text))) return "quote";
  return null;
}

/** One line of a top-level text block. */
interface DocLine {
  text: string;
  /** Where the line starts. */
  pos: number;
  /** Where its block starts: a marker on a block's first line leaves the whole block out. */
  block: number;
  first: boolean;
}

function linesOfTextblock(block: PMNode, offset: number): DocLine[] {
  const lines: DocLine[] = [];
  let line: DocLine = { text: "", pos: offset + 1, block: offset, first: true };
  block.forEach((child, childOffset) => {
    if (child.type.name === "hardBreak") {
      lines.push(line);
      line = { text: "", pos: offset + 1 + childOffset + child.nodeSize, block: offset, first: false };
    } else if (child.isText) {
      line.text += child.text ?? "";
    }
  });
  lines.push(line);
  return lines;
}

function isQuoteBlock(node: PMNode): boolean {
  return node.type.name === "blockquote" || node.type.name === QUOTED_MESSAGE_NODE;
}

function isInlineLeaf(node: PMNode): boolean {
  return node.isInline && node.isLeaf && !node.isText && node.type.name !== "hardBreak";
}

/**
 * The part of `range` that holds something written: text that is not blank,
 * or an inline image. The blank ends of a selection, and the paragraph
 * boundary a selection was dragged over, are left out. Null when nothing is
 * written in it.
 */
export function trimToWritten(doc: PMNode, range: DocRange): DocRange | null {
  let first = Infinity;
  let last = -Infinity;
  doc.nodesBetween(range.from, range.to, (node, pos) => {
    if (node.isText) {
      const start = Math.max(pos, range.from);
      const end = Math.min(pos + node.nodeSize, range.to);
      const text = (node.text ?? "").slice(start - pos, end - pos);
      const lead = text.search(/\S/);
      if (lead === -1) return false;
      first = Math.min(first, start + lead);
      last = Math.max(last, start + text.trimEnd().length);
      return false;
    }
    if (isInlineLeaf(node) && pos >= range.from && pos + node.nodeSize <= range.to) {
      first = Math.min(first, pos);
      last = Math.max(last, pos + node.nodeSize);
    }
    return true;
  });
  return first < last ? { from: first, to: last } : null;
}

/**
 * Where the lines of the document say the user's text ends: at a signature,
 * and, when `quotes` is set, at the line or the header block that opens a
 * quoted message.
 */
function findLineMarker(doc: PMNode, quotes: boolean): { pos: number; kind: MarkerKind } | null {
  const lines: DocLine[] = [];
  doc.forEach((block, offset) => {
    if (block.isTextblock && !block.type.spec.code) lines.push(...linesOfTextblock(block, offset));
    // Anything else (a list, a quote, a rule) is a gap: a header block does not run across it.
    else lines.push({ text: "", pos: offset, block: offset, first: true });
  });

  const cut = (line: DocLine) => (line.first ? line.block : line.pos);
  let found: { pos: number; kind: MarkerKind } | null = null;
  for (const line of lines) {
    const kind = markerOf(line.text, quotes);
    if (kind) {
      found = { pos: cut(line), kind };
      break;
    }
  }

  if (quotes) {
    // "Da: … Inviato: … A: … Oggetto: …", one line under the other.
    const start = findQuotedHeaderBlock(lines.map((line) => line.text).join("\n"));
    if (start !== -1) {
      let offset = 0;
      for (const line of lines) {
        if (offset >= start) {
          const pos = cut(line);
          if (!found || pos < found.pos) found = { pos, kind: "quote" };
          break;
        }
        offset += line.text.length + 1;
      }
    }
  }
  return found;
}

/**
 * Where the user's text ends above the quote block at `index`: at the block,
 * or at the line right over it when that is the line a mail program writes
 * above a quoted message. The line is the block's first until a Backspace at
 * its start lifts it out of the block: it is still not the user's.
 */
function quoteStart(doc: PMNode, index: number, offset: number): number {
  let pos = offset;
  for (let i = index - 1; i >= 0; i--) {
    const block = doc.child(i);
    pos -= block.nodeSize;
    if (!block.isTextblock || block.type.spec.code) break;
    const written = linesOfTextblock(block, pos).filter((line) => line.text.trim());
    const last = written[written.length - 1];
    // An empty line between the two changes nothing.
    if (!last) continue;
    if (markerOf(last.text, true) !== "quote") break;
    return last.first ? last.block : last.pos;
  }
  return offset;
}

/** Finds the user's own text in the document of a message being written. */
export function findOwnText(doc: PMNode): OwnText {
  let hasAppQuote = false;
  doc.forEach((block) => {
    if (block.type.name === QUOTED_MESSAGE_NODE) hasAppQuote = true;
  });

  // With the app's own quotation in the document the border is that block:
  // a line the user types is not taken for the start of a quoted message,
  // unless it sits right above a quoted block (see quoteStart).
  const marker = findLineMarker(doc, !hasAppQuote);
  const end = marker ? marker.pos : doc.content.size;

  const areas: DocRange[] = [];
  let start = 0;
  let endsAt: OwnText["endsAt"] = null;
  doc.forEach((block, offset, index) => {
    if (offset >= end || !isQuoteBlock(block)) return;
    areas.push({ from: start, to: Math.max(start, quoteStart(doc, index, offset)) });
    start = offset + block.nodeSize;
    endsAt ??= "quote";
  });
  areas.push({ from: start, to: Math.max(start, end) });
  if (marker) endsAt ??= marker.kind;

  const kept = areas.filter((area, index) => index === 0 || area.to > area.from);
  let text: DocRange | null = null;
  for (const area of kept) {
    text = trimToWritten(doc, area);
    if (text) break;
  }
  return { area: kept[0] ?? { from: 0, to: 0 }, areas: kept, text, endsAt };
}

/** Whether a stretch of the document lies entirely in one stretch of the user's own text. */
export function isInOwnArea(doc: PMNode, from: number, to: number): boolean {
  return findOwnText(doc).areas.some((area) => from >= area.from && to <= area.to);
}

// --- Lists -------------------------------------------------------------------

const LIST_TYPES = new Set(["bulletList", "orderedList"]);
const LIST_ITEM = "listItem";

export function isListNode(node: PMNode | null | undefined): boolean {
  return !!node && LIST_TYPES.has(node.type.name);
}

/**
 * A range that takes in more than one item of a list, grown to whole items:
 * the items are rewritten as items, and the list stays a list. A range inside
 * one item is left as it is.
 */
export function wholeListItems(doc: PMNode, range: DocRange): DocRange {
  const $from = doc.resolve(range.from);
  const $to = doc.resolve(range.to);
  const shared = $from.sharedDepth(range.to);
  let { from, to } = range;
  for (let depth = shared + 1; depth <= $from.depth; depth++) {
    if ($from.node(depth).type.name === LIST_ITEM) {
      from = $from.before(depth);
      break;
    }
  }
  for (let depth = shared + 1; depth <= $to.depth; depth++) {
    if ($to.node(depth).type.name === LIST_ITEM) {
      to = $to.after(depth);
      break;
    }
  }
  return { from, to };
}

/** Whether a range covers whole items of one list, and nothing else. */
export function isListItemRange(doc: PMNode, range: DocRange): boolean {
  if (range.to <= range.from) return false;
  const $from = doc.resolve(range.from);
  const $to = doc.resolve(range.to);
  return $from.sameParent($to) && isListNode($from.parent);
}

/**
 * The content of a range. Whole items of a list come wrapped in a list of
 * the same kind (numbered from the number the first of them has), so that
 * what is read from them, as text or as markup, is still a list.
 */
export function sourceFragment(doc: PMNode, range: DocRange): Fragment {
  const content = doc.slice(range.from, range.to).content;
  if (!isListItemRange(doc, range)) return content;
  const $from = doc.resolve(range.from);
  const list = $from.parent;
  const attrs =
    list.type.name === "orderedList"
      ? { ...list.attrs, start: (typeof list.attrs.start === "number" ? list.attrs.start : 1) + $from.index() }
      : list.attrs;
  return Fragment.from(list.type.create(attrs, content));
}

// --- Images and other inline objects ------------------------------------------

const LEAF_TOKEN = /\[\s*img[\s-]*(\d+)\s*\]/gi;

/**
 * Puts a short token ("[img-1]") in place of each inline object of the
 * content (an image, mostly), and lists the objects in `leaves`. A model is
 * given the token, never the picture, and is asked to leave it where it is.
 */
export function hideInlineLeaves(fragment: Fragment, schema: Schema, leaves: PMNode[]): Fragment {
  const nodes: PMNode[] = [];
  fragment.forEach((node) => {
    if (isInlineLeaf(node)) {
      leaves.push(node);
      nodes.push(schema.text(`[img-${leaves.length}]`));
    } else if (node.isLeaf) {
      nodes.push(node);
    } else {
      nodes.push(node.copy(hideInlineLeaves(node.content, schema, leaves)));
    }
  });
  return Fragment.fromArray(nodes);
}

/**
 * Puts the objects of `leaves` back where their tokens are. `shown` receives
 * the index of each object that found its place.
 */
export function showInlineLeaves(fragment: Fragment, leaves: PMNode[], shown: Set<number> = new Set()): Fragment {
  if (leaves.length === 0) return fragment;
  const nodes: PMNode[] = [];
  fragment.forEach((node) => {
    if (node.isText) {
      const text = node.text ?? "";
      let last = 0;
      for (const match of text.matchAll(LEAF_TOKEN)) {
        const index = Number(match[1]) - 1;
        const leaf = leaves[index];
        if (!leaf || shown.has(index)) continue;
        if (match.index > last) nodes.push(node.cut(last, match.index));
        nodes.push(leaf);
        shown.add(index);
        last = match.index + match[0].length;
      }
      if (last === 0) nodes.push(node);
      else if (last < text.length) nodes.push(node.cut(last));
    } else if (node.isLeaf) {
      nodes.push(node);
    } else {
      nodes.push(node.copy(showInlineLeaves(node.content, leaves, shown)));
    }
  });
  return Fragment.fromArray(nodes);
}

// --- Plain text ----------------------------------------------------------------

function inlineToText(fragment: Fragment): string {
  let text = "";
  fragment.forEach((node) => {
    if (node.isText) text += node.text ?? "";
    else if (node.type.name === "hardBreak") text += "\n";
  });
  return text;
}

function blockToText(node: PMNode): string | null {
  if (node.isTextblock) return inlineToText(node.content);
  const ordered = node.type.name === "orderedList";
  if (ordered || node.type.name === "bulletList") {
    const first = ordered && typeof node.attrs.start === "number" ? node.attrs.start : 1;
    const items: string[] = [];
    node.forEach((item, _offset, index) => {
      const body = blocksToText(item.content).replace(/\n{2,}/g, "\n");
      items.push(`${ordered ? `${first + index}. ` : "- "}${body}`);
    });
    return items.join("\n");
  }
  if (node.isLeaf) return null;
  return blocksToText(node.content);
}

function blocksToText(fragment: Fragment): string {
  if (fragment.firstChild?.isInline) return inlineToText(fragment);
  const blocks: string[] = [];
  fragment.forEach((node) => {
    const text = blockToText(node);
    if (text !== null) blocks.push(text);
  });
  return blocks.join("\n\n");
}

/**
 * Content as the plain text a model is given: a blank line between
 * paragraphs, a line break where the user put one, "- " and "1. " in front
 * of list items.
 */
export function fragmentToPlainText(fragment: Fragment): string {
  return blocksToText(fragment)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A stretch of the document as the plain text a model is given. */
export function rangeToPlainText(doc: PMNode, range: DocRange): string {
  return fragmentToPlainText(sourceFragment(doc, range));
}

const PLAIN_NODES = new Set(["doc", "paragraph", "text", "hardBreak"]);
const LIST_NODES = new Set(["bulletList", "orderedList", LIST_ITEM]);

/**
 * Whether a stretch of the document holds more than plain paragraphs: bold,
 * links, headings and so on. Lists count only when `lists` says so (plain
 * text can carry a list, with a dash in front of each item), except a list
 * inside another: plain text has one level. Images do not count: they travel
 * as tokens, whatever the text around them becomes.
 */
export function hasFormatting(doc: PMNode, range: DocRange, options: { lists?: boolean } = {}): boolean {
  let found = false;
  doc.nodesBetween(range.from, range.to, (node, _pos, parent) => {
    if (found || isInlineLeaf(node)) return false;
    if (node.marks.length > 0) found = true;
    else if (LIST_NODES.has(node.type.name)) found = options.lists === true || (isListNode(node) && parent?.type.name === LIST_ITEM);
    else if (!PLAIN_NODES.has(node.type.name)) found = true;
    return !found;
  });
  return found;
}

/** Whether content holds a list, at any depth. */
export function hasList(fragment: Fragment): boolean {
  let found = false;
  fragment.descendants((node) => {
    if (isListNode(node)) found = true;
    return !found;
  });
  return found;
}

/** Whether anything inline (text, a line break, an image) lies between two positions. */
function hasInlineBetween(doc: PMNode, from: number, to: number): boolean {
  if (from >= to) return false;
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    if (node.isInline) found = true;
    return !found;
  });
  return found;
}

/**
 * The range to replace when new text takes the place of `range`. An end of
 * the range that covers its whole block (nothing else is written there) grows
 * to include the block, so the new paragraphs take its place instead of being
 * poured into what is left of it. A range inside one text block is left as
 * it is.
 */
export function replacementRange(doc: PMNode, range: DocRange): DocRange {
  const $from = doc.resolve(range.from);
  const $to = doc.resolve(range.to);
  if ($from.sameParent($to) && $from.parent.isTextblock) return range;
  const shared = $from.sharedDepth(range.to);
  let { from, to } = range;
  for (let depth = $from.depth; depth > shared; depth--) {
    if (hasInlineBetween(doc, $from.start(depth), range.from)) break;
    from = $from.before(depth);
  }
  for (let depth = $to.depth; depth > shared; depth--) {
    if (hasInlineBetween(doc, range.to, $to.end(depth))) break;
    to = $to.after(depth);
  }
  return { from, to };
}
