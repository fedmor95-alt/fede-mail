import type { Fragment, Node as PMNode } from "@tiptap/pm/model";

/**
 * Which part of the document is the user's own text.
 *
 * A reply opens with the original message already in the editor, under a
 * line such as "Il 3/2/2026, Mario Rossi <mario@example.com> ha scritto:".
 * The editor has no node for it: the wrapper the app builds is flattened
 * into ordinary paragraphs, and a forwarded message even shares its first
 * paragraph with the empty lines left for the user. So the border is found
 * by reading the document: the user's text ends where the first quotation
 * (a quote block, or one of those lines) or a signature begins.
 */

export interface DocRange {
  from: number;
  to: number;
}

export interface OwnText {
  /** Where the user's own text can be: from the top of the document down to the quoted original or the signature. */
  area: DocRange;
  /** What the user wrote, without the empty lines around it. Null when nothing is written yet. */
  text: DocRange | null;
  /** What ends the area, when something does. */
  endsAt: "quote" | "signature" | null;
}

const MAX_MARKER_LENGTH = 300;

/** "Il 3/2/2026, 10:15, Mario <m@x.it> ha scritto:" and its equivalents in the mail of other programs. */
const ATTRIBUTION_LINES = [
  /^Il\s.*\d.*\sha scritto:$/i,
  /^On\s.*\d.*\swrote:$/i,
  /^Le\s.*\d.*\sa écrit\s?:$/i,
  /^Am\s.*\d.*\sschrieb\b.*:$/i,
  /^El\s.*\d.*\sescribió:$/i,
];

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

function markerOf(line: string): "quote" | "signature" | null {
  const text = line.trim();
  if (!text || text.length > MAX_MARKER_LENGTH) return null;
  if (SIGNATURE_LINES.some((pattern) => pattern.test(text))) return "signature";
  if (FORWARD_LINE.test(text) || ATTRIBUTION_LINES.some((pattern) => pattern.test(text))) return "quote";
  return null;
}

/** The first line of a top-level text block that starts a quotation or a signature, with where that line begins. */
function markerInTextblock(block: PMNode, contentStart: number): { pos: number; kind: "quote" | "signature" } | null {
  let lineStart = contentStart;
  let lineText = "";
  let found: { pos: number; kind: "quote" | "signature" } | null = null;

  const closeLine = () => {
    const kind = markerOf(lineText);
    if (kind && !found) found = { pos: lineStart, kind };
  };

  block.forEach((child, offset) => {
    if (found) return;
    if (child.type.name === "hardBreak") {
      closeLine();
      lineStart = contentStart + offset + child.nodeSize;
      lineText = "";
    } else if (child.isText) {
      lineText += child.text ?? "";
    }
  });
  closeLine();
  return found;
}

function isInlineLeaf(node: PMNode): boolean {
  return node.isInline && node.isLeaf && !node.isText && node.type.name !== "hardBreak";
}

/** The stretch of `area` that holds something written: text that is not blank, or an inline image. */
function writtenRange(doc: PMNode, area: DocRange): DocRange | null {
  let first = Infinity;
  let last = -Infinity;
  doc.nodesBetween(area.from, area.to, (node, pos) => {
    if (node.isText) {
      const start = Math.max(pos, area.from);
      const end = Math.min(pos + node.nodeSize, area.to);
      const text = (node.text ?? "").slice(start - pos, end - pos);
      const lead = text.search(/\S/);
      if (lead === -1) return false;
      first = Math.min(first, start + lead);
      last = Math.max(last, start + text.trimEnd().length);
      return false;
    }
    if (isInlineLeaf(node) && pos >= area.from && pos + node.nodeSize <= area.to) {
      first = Math.min(first, pos);
      last = Math.max(last, pos + node.nodeSize);
    }
    return true;
  });
  return first < last ? { from: first, to: last } : null;
}

/** Finds the user's own text in the document of a message being written. */
export function findOwnText(doc: PMNode): OwnText {
  let end = doc.content.size;
  let endsAt: OwnText["endsAt"] = null;

  doc.forEach((block, offset) => {
    if (endsAt) return;
    if (block.type.name === "blockquote") {
      end = offset;
      endsAt = "quote";
    } else if (block.isTextblock && !block.type.spec.code) {
      const marker = markerInTextblock(block, offset + 1);
      if (marker) {
        // A marker on the block's first line leaves the whole block out.
        end = marker.pos === offset + 1 ? offset : marker.pos;
        endsAt = marker.kind;
      }
    }
  });

  const area = { from: 0, to: end };
  return { area, text: writtenRange(doc, area), endsAt };
}

/** Whether a stretch of the document lies entirely in the user's own text area. */
export function isInOwnArea(doc: PMNode, from: number, to: number): boolean {
  const { area } = findOwnText(doc);
  return from >= area.from && to <= area.to;
}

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
 * A stretch of the document as the plain text a model is given: a blank line
 * between paragraphs, a line break where the user put one, "- " and "1. " in
 * front of list items.
 */
export function rangeToPlainText(doc: PMNode, range: DocRange): string {
  return blocksToText(doc.slice(range.from, range.to).content)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const PLAIN_NODES = new Set(["doc", "paragraph", "text", "hardBreak"]);
const LIST_NODES = new Set(["bulletList", "orderedList", "listItem"]);

/**
 * Whether a stretch of the document holds more than plain paragraphs: bold,
 * links, headings, images and so on. Lists count only when `lists` says so
 * (plain text can carry a list, with a dash in front of each item).
 */
export function hasFormatting(doc: PMNode, range: DocRange, options: { lists?: boolean } = {}): boolean {
  let found = false;
  doc.nodesBetween(range.from, range.to, (node) => {
    if (found) return false;
    if (node.marks.length > 0) found = true;
    else if (LIST_NODES.has(node.type.name)) found = options.lists === true;
    else if (!PLAIN_NODES.has(node.type.name)) found = true;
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
 * The range to replace when new text takes the place of `range`. A range
 * that covers whole top-level blocks (nothing else is written in its first
 * and last block) grows to include them, so the new paragraphs take their
 * place instead of being poured into what is left of them. A range inside
 * one text block is left as it is.
 */
export function replacementRange(doc: PMNode, range: DocRange): DocRange {
  const $from = doc.resolve(range.from);
  const $to = doc.resolve(range.to);
  if ($from.depth === 0 || $to.depth === 0 || $from.sameParent($to)) return range;
  const cleanStart = !hasInlineBetween(doc, $from.start(1), range.from);
  const cleanEnd = !hasInlineBetween(doc, range.to, $to.end(1));
  return {
    from: cleanStart ? $from.before(1) : range.from,
    to: cleanEnd ? $to.after(1) : range.to,
  };
}
