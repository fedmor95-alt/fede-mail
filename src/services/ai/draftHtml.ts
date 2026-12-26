import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";

/**
 * A draft written by a model as the body of a reply: its paragraphs as HTML,
 * with nothing in it that the model (or the mail it read) could have slipped
 * in as markup. Kept apart from the AI services so that the reader can use
 * it without loading them.
 */
export function draftAsHtml(draft: string): string {
  const html = draft
    .trim()
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
    .join("");
  return sanitizeHtml(html);
}
