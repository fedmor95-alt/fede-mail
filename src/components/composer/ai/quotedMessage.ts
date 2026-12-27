import { Node } from "@tiptap/core";

/**
 * The message being answered, as the app puts it under a reply: a block of
 * its own in the document, with the line on its left that the wrapper has in
 * the mail that is sent.
 *
 * Without this node the wrapper is not in the editor's schema: the quoted
 * message was poured into ordinary paragraphs, and only the wording of its
 * first line ("Il …, … ha scritto:") told it from the user's own text.
 */

/** The look of the wrapper the app builds around a quoted message (see ThreadView's buildQuote). */
const QUOTE_STYLE = "border-left:2px solid #ccc;padding-left:12px;margin-left:0;color:#666";

/** A `div` with a line on its left and its content moved in: the app's own wrapper, also in a draft saved earlier. */
function isQuoteWrapper(element: HTMLElement): boolean {
  const style = element.getAttribute("style") ?? "";
  return /border-left\s*:/i.test(style) && /padding-left\s*:/i.test(style);
}

export const QuotedMessage = Node.create({
  name: "quotedMessage",
  group: "block",
  content: "block+",
  defining: true,

  parseHTML() {
    return [
      { tag: "div[data-quoted-message]" },
      // The quotation of a message written in Gmail.
      { tag: "div.gmail_quote" },
      { tag: "div", getAttrs: (element) => (isQuoteWrapper(element as HTMLElement) ? null : false) },
    ];
  },

  renderHTML() {
    return ["div", { "data-quoted-message": "", style: QUOTE_STYLE }, 0];
  },
});
