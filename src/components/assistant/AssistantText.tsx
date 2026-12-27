import type { ReactNode } from "react";
import { CITATION, citationNumbers, type AssistantSource } from "@/services/ai/assistant";

/**
 * What a model wrote, shown safely: paragraphs, lists, bold and the marks
 * that point at its sources. The text is never put on the page as HTML:
 * whatever else it contains (tags, links, scripts) stays plain text.
 */

export type AssistantBlock =
  | { kind: "paragraph"; lines: string[] }
  | { kind: "list"; ordered: boolean; items: string[] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,2}[.)]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;

/** The text as paragraphs and lists, in order. */
export function parseAssistantText(text: string): AssistantBlock[] {
  const blocks: AssistantBlock[] = [];
  let current: AssistantBlock | null = null;
  const close = () => {
    if (current) blocks.push(current);
    current = null;
  };

  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      close();
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    const item = bullet?.[1] ?? numbered?.[1];
    if (item !== undefined) {
      const ordered = !bullet;
      if (current?.kind !== "list" || current.ordered !== ordered) {
        close();
        current = { kind: "list", ordered, items: [] };
      }
      current.items.push(item.trim());
      continue;
    }
    // A heading is shown as a line in bold: the panel is too narrow for titles.
    const heading = HEADING.exec(line)?.[1]?.trim();
    const content = heading ? `**${heading.replace(/\*\*/g, "")}**` : line.trim();
    if (current?.kind === "list" && /^\s{2,}\S/.test(raw) && !heading) {
      // An indented line under a list item carries it on.
      const last = current.items.length - 1;
      current.items[last] = `${current.items[last] ?? ""} ${content}`;
      continue;
    }
    if (current?.kind !== "paragraph" || heading) {
      close();
      current = { kind: "paragraph", lines: [] };
    }
    current.lines.push(content);
    if (heading) close();
  }
  close();
  return blocks;
}

export type InlinePart =
  | { kind: "text"; text: string; bold: boolean }
  | { kind: "citation"; n: number; bold: boolean };

/**
 * A line as text, bold text and citations. Only the numbers in `known` are
 * citations: any other "[3]" stays text.
 */
export function inlineParts(line: string, known: ReadonlySet<number>): InlinePart[] {
  const parts: InlinePart[] = [];
  const pieces = line.split("**");
  // An odd count means every "**" has its pair; otherwise the last one is just two asterisks.
  const paired = pieces.length % 2 === 1;
  pieces.forEach((piece, index) => {
    const unpairedTail = !paired && index === pieces.length - 1;
    const bold = index % 2 === 1 && !unpairedTail;
    const text = unpairedTail ? `**${piece}` : piece;
    if (!text) return;
    let from = 0;
    for (const match of text.matchAll(CITATION)) {
      const numbers = citationNumbers(match[0]);
      if (!numbers.every((n) => known.has(n))) continue;
      const at = match.index ?? 0;
      if (at > from) parts.push({ kind: "text", text: text.slice(from, at), bold });
      for (const n of numbers) parts.push({ kind: "citation", n, bold });
      from = at + match[0].length;
    }
    if (from < text.length) parts.push({ kind: "text", text: text.slice(from), bold });
  });
  return parts;
}

interface AssistantTextProps {
  text: string;
  /** The sources the answer may cite. */
  sources?: AssistantSource[];
  onOpenSource?: (source: AssistantSource) => void;
  className?: string;
}

export function AssistantText({ text, sources = [], onOpenSource, className = "" }: AssistantTextProps) {
  const known = new Set(sources.map((s) => s.n));

  const inline = (line: string): ReactNode[] =>
    inlineParts(line, known).map((part, index) => {
      if (part.kind === "text") {
        return part.bold ? <strong key={index}>{part.text}</strong> : <span key={index}>{part.text}</span>;
      }
      const source = sources.find((s) => s.n === part.n);
      return (
        <button
          key={index}
          type="button"
          onClick={() => source && onOpenSource?.(source)}
          title={source?.subject || "(senza oggetto)"}
          aria-label={`Apri la fonte ${part.n}: ${source?.subject || "(senza oggetto)"}`}
          className="inline-flex items-center justify-center align-baseline mx-0.5 px-1 min-w-4 h-4 rounded text-[0.625rem] font-medium bg-accent/10 text-accent hover:bg-accent/20 transition-colors"
        >
          {part.n}
        </button>
      );
    });

  return (
    <div className={`space-y-2 text-sm text-text-primary leading-relaxed break-words ${className}`}>
      {parseAssistantText(text).map((block, index) => {
        if (block.kind === "paragraph") {
          return (
            <p key={index}>
              {block.lines.map((line, i) => (
                <span key={i}>
                  {i > 0 && <br />}
                  {inline(line)}
                </span>
              ))}
            </p>
          );
        }
        const List = block.ordered ? "ol" : "ul";
        return (
          <List key={index} className={`pl-5 space-y-1 ${block.ordered ? "list-decimal" : "list-disc"}`}>
            {block.items.map((item, i) => (
              <li key={i}>{inline(item)}</li>
            ))}
          </List>
        );
      })}
    </div>
  );
}
