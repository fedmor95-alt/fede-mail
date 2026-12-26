import { createNodeFromContent } from "@tiptap/core";
import { Fragment, Slice, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";
import { isListItemRange, isListNode, type DocRange } from "./scope";

/**
 * From a model's plain text to content of the editor.
 *
 * The text is escaped, laid out as paragraphs and lists, passed through the
 * app's sanitizer and read by Tiptap's own content parser. Whatever a model
 * writes, tags included, ends up in the document as text.
 */

const BULLET_LINE = /^\s*[-*•]\s+(.+)$/;
const NUMBERED_LINE = /^\s*(\d{1,3})[.)]\s+(.+)$/;

type LineKind = "p" | "ul" | "ol";

interface Line {
  kind: LineKind;
  /** The line without its marker. */
  text: string;
  /** The line as it was written, marker included. */
  raw: string;
  /** The number a numbered line starts with. */
  number: number;
}

function readLine(line: string): Line {
  const raw = line.trim();
  const bullet = BULLET_LINE.exec(line);
  if (bullet?.[1]) return { kind: "ul", text: bullet[1], raw, number: 1 };
  const numbered = NUMBERED_LINE.exec(line);
  if (numbered?.[2]) return { kind: "ol", text: numbered[2], raw, number: Number(numbered[1]) };
  return { kind: "p", text: raw, raw, number: 1 };
}

function renderRun(kind: LineKind, lines: Line[]): string {
  if (kind === "p") return `<p>${lines.map((line) => escapeHtml(line.text)).join("<br>")}</p>`;
  const items = lines.map((line) => `<li><p>${escapeHtml(line.text)}</p></li>`).join("");
  if (kind === "ul") return `<ul>${items}</ul>`;
  // A list that does not start at one keeps its numbers.
  const first = lines[0]?.number ?? 1;
  return first === 1 ? `<ol>${items}</ol>` : `<ol start="${first}">${items}</ol>`;
}

export interface AiTextOptions {
  /**
   * A single line that starts with a dash or a number is a list of one item.
   * Set when the text being rewritten holds a list. Otherwise a list
   * takes two such lines in a row: "3. marzo alle 10" and the "- Federico"
   * that closes a message are ordinary lines, and keep their first characters.
   */
  singleItemLists?: boolean;
}

/**
 * Plain text as the simple HTML the editor holds: a paragraph for each block
 * of text separated by a blank line, a line break for each single new line,
 * a list for lines in a row that start with "- " or "1.". Returns "" for
 * blank text.
 */
export function aiTextToHtml(text: string, options: AiTextOptions = {}): string {
  const blocks = text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((block) => block.split("\n").filter((line) => line.trim()))
    .filter((lines) => lines.length > 0);

  let html = "";
  for (const blockLines of blocks) {
    // Lines of the same kind in a row.
    const runs: Array<{ kind: LineKind; lines: Line[] }> = [];
    for (const line of blockLines.map(readLine)) {
      const run = runs[runs.length - 1];
      if (run && run.kind === line.kind) run.lines.push(line);
      else runs.push({ kind: line.kind, lines: [line] });
    }

    // A list line on its own goes back to being text, marker and all, and
    // joins the lines of text next to it.
    const merged: Array<{ kind: LineKind; lines: Line[] }> = [];
    for (const run of runs) {
      const lone = run.kind !== "p" && run.lines.length < 2 && !options.singleItemLists;
      const lines = lone ? run.lines.map((line) => ({ ...line, kind: "p" as const, text: line.raw })) : run.lines;
      const kind = lone ? "p" : run.kind;
      const previous = merged[merged.length - 1];
      if (previous && previous.kind === "p" && kind === "p") previous.lines.push(...lines);
      else merged.push({ kind, lines: [...lines] });
    }

    for (const run of merged) html += renderRun(run.kind, run.lines);
  }
  return sanitizeAiHtml(html);
}

/**
 * The app's sanitizer for markup that goes into the editor. It is the same
 * sanitizer, and it lets through one thing more: the number a numbered list
 * starts from, which it would drop (a list translated from its third item
 * would start again at one). The number crosses it as a data attribute.
 */
export function sanitizeAiHtml(html: string): string {
  const marked = html.replace(/<ol\b([^>]*?)\sstart="(\d{1,4})"/gi, '<ol$1 data-list-start="$2"');
  return sanitizeHtml(marked).replace(/<ol\b([^>]*?)\sdata-list-start="(\d{1,4})"/gi, '<ol$1 start="$2"');
}

/** HTML that has already been through the sanitizer, as content of this editor. */
export function htmlToFragment(html: string, schema: Schema): Fragment {
  const parsed = createNodeFromContent(html, schema, { parseOptions: { preserveWhitespace: false } });
  return parsed instanceof Fragment ? parsed : Fragment.from(parsed as PMNode);
}

/** Content as items of a list: the items of the lists in it, and an item for each other block. */
function asListItems(fragment: Fragment, schema: Schema): Fragment {
  const itemType = schema.nodes.listItem;
  const paragraphType = schema.nodes.paragraph;
  if (!itemType || !paragraphType) return fragment;
  const items: PMNode[] = [];
  fragment.forEach((node) => {
    if (isListNode(node)) {
      node.forEach((item) => items.push(item));
    } else if (node.type === itemType) {
      items.push(node);
    } else if (node.isTextblock) {
      if (node.content.size > 0) items.push(itemType.create(null, paragraphType.create(null, node.content)));
    } else if (!node.isLeaf) {
      asListItems(node.content, schema).forEach((item) => items.push(item));
    }
  });
  return Fragment.fromArray(items);
}

/**
 * Puts `fragment` in place of `range` and returns where it ended up.
 *
 * When the range starts or ends inside a text block and the new content
 * starts or ends with one, the two are joined: a sentence rewritten in the
 * middle of a paragraph stays in that paragraph. Items of a list are replaced
 * by items, in the list they were in: it stays one list, of the same kind.
 */
export function replaceRangeWith(tr: Transaction, range: DocRange, fragment: Fragment): DocRange {
  const before = tr.steps.length;

  if (isListItemRange(tr.doc, range)) {
    const items = asListItems(fragment, tr.doc.type.schema);
    if (items.childCount > 0) {
      tr.replace(range.from, range.to, new Slice(items, 0, 0));
      const mapping = tr.mapping.slice(before);
      return { from: mapping.map(range.from, -1), to: mapping.map(range.to, 1) };
    }
  }

  const $from = tr.doc.resolve(range.from);
  const $to = tr.doc.resolve(range.to);
  const first = fragment.firstChild;
  const last = fragment.lastChild;
  // New items go on in the list the range starts or ends in.
  const openStart = ($from.parent.isTextblock && first?.isTextblock) || (isListNode($from.parent) && isListNode(first)) ? 1 : 0;
  const openEnd = ($to.parent.isTextblock && last?.isTextblock) || (isListNode($to.parent) && isListNode(last)) ? 1 : 0;
  tr.replaceRange(range.from, range.to, new Slice(fragment, openStart, openEnd));
  const mapping = tr.mapping.slice(before);
  return { from: mapping.map(range.from, -1), to: mapping.map(range.to, 1) };
}
