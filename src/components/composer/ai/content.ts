import { createNodeFromContent } from "@tiptap/core";
import { Fragment, Slice, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";
import type { DocRange } from "./scope";

/**
 * From a model's plain text to content of the editor.
 *
 * The text is escaped, laid out as paragraphs and lists, passed through the
 * app's sanitizer and read by Tiptap's own content parser. Whatever a model
 * writes, tags included, ends up in the document as text.
 */

const BULLET_LINE = /^\s*[-*•]\s+(.+)$/;
const NUMBERED_LINE = /^\s*\d{1,3}[.)]\s+(.+)$/;

type LineKind = "p" | "ul" | "ol";

function lineKind(line: string): { kind: LineKind; text: string } {
  const bullet = BULLET_LINE.exec(line);
  if (bullet?.[1]) return { kind: "ul", text: bullet[1] };
  const numbered = NUMBERED_LINE.exec(line);
  if (numbered?.[1]) return { kind: "ol", text: numbered[1] };
  return { kind: "p", text: line.trim() };
}

function renderRun(kind: LineKind, lines: string[]): string {
  if (kind === "p") return `<p>${lines.map(escapeHtml).join("<br>")}</p>`;
  return `<${kind}>${lines.map((line) => `<li><p>${escapeHtml(line)}</p></li>`).join("")}</${kind}>`;
}

/**
 * Plain text as the simple HTML the editor holds: a paragraph for each block
 * of text separated by a blank line, a line break for each single new line,
 * a list for lines that start with "- " or "1.". Returns "" for blank text.
 */
export function aiTextToHtml(text: string): string {
  const blocks = text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((block) => block.split("\n").filter((line) => line.trim()))
    .filter((lines) => lines.length > 0);

  let html = "";
  for (const lines of blocks) {
    let run: { kind: LineKind; lines: string[] } | null = null;
    for (const line of lines) {
      const { kind, text: content } = lineKind(line);
      if (run && run.kind === kind) {
        run.lines.push(content);
      } else {
        if (run) html += renderRun(run.kind, run.lines);
        run = { kind, lines: [content] };
      }
    }
    if (run) html += renderRun(run.kind, run.lines);
  }
  return sanitizeHtml(html);
}

/** HTML that has already been through the sanitizer, as content of this editor. */
export function htmlToFragment(html: string, schema: Schema): Fragment {
  const parsed = createNodeFromContent(html, schema, { parseOptions: { preserveWhitespace: false } });
  return parsed instanceof Fragment ? parsed : Fragment.from(parsed as PMNode);
}

/**
 * Puts `fragment` in place of `range` and returns where it ended up. When the
 * range starts or ends inside a text block and the new content starts or
 * ends with one, the two are joined: a sentence rewritten in the middle of a
 * paragraph stays in that paragraph.
 */
export function replaceRangeWith(tr: Transaction, range: DocRange, fragment: Fragment): DocRange {
  const $from = tr.doc.resolve(range.from);
  const $to = tr.doc.resolve(range.to);
  const openStart = $from.parent.isTextblock && fragment.firstChild?.isTextblock ? 1 : 0;
  const openEnd = $to.parent.isTextblock && fragment.lastChild?.isTextblock ? 1 : 0;
  const before = tr.steps.length;
  tr.replaceRange(range.from, range.to, new Slice(fragment, openStart, openEnd));
  const mapping = tr.mapping.slice(before);
  return { from: mapping.map(range.from, -1), to: mapping.map(range.to, 1) };
}
