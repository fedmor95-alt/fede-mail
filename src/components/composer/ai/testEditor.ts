import { Editor } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { AiWriting } from "./aiWritingExtension";
import { QuotedMessage } from "./quotedMessage";

/** A real editor, as the composer builds it, for tests. */
export function createTestEditor(content = ""): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  return new Editor({
    element,
    extensions: [StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false } }),
      Image.configure({ inline: true, allowBase64: true }),
      QuotedMessage,
      AiWriting,
    ],
    content,
  });
}

/** Where `text` starts in the document. */
export function positionOf(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText) {
      const index = (node.text ?? "").indexOf(text);
      if (index !== -1) found = pos + index;
    }
    return true;
  });
  if (found === -1) throw new Error(`"${text}" is not in the document`);
  return found;
}

/** Selects from the start of `first` to the end of `last` (or of `first`). */
export function selectText(editor: Editor, first: string, last = first): void {
  const from = positionOf(editor, first);
  const to = positionOf(editor, last) + last.length;
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
}

/** The reply quotation the app puts in the composer (see ThreadView's buildQuote). */
export function replyQuote(body = "<p>Ciao, ci vediamo lunedì?</p><p>Mario</p>"): string {
  return `<br><br><div style="border-left:2px solid #ccc;padding-left:12px;margin-left:0;color:#666">Il 1/2/2026, 10:00:00, Mario Rossi &lt;mario@example.com&gt; ha scritto:<br>${body}</div>`;
}

/** The forwarded message the app puts in the composer (see ThreadView's buildForwardQuote). */
export function forwardQuote(body = "<p>Testo del messaggio inoltrato.</p>"): string {
  return `<br><br>---------- Messaggio inoltrato ---------<br>Da: Mario Rossi &lt;mario@example.com&gt;<br>Data: 1/2/2026, 10:00:00<br>Oggetto: Preventivo<br>A: io@example.com<br><br>${body}`;
}

/**
 * The same quotation without the block around it: how it reaches the editor
 * from a draft saved by an older version, or by a program that does not mark
 * its quotations. Only the wording of its first line tells it from the user's text.
 */
export function flatReplyQuote(body = "<p>Ciao, ci vediamo lunedì?</p><p>Mario</p>"): string {
  return `<p>Il 1/2/2026, 10:00:00, Mario Rossi &lt;mario@example.com&gt; ha scritto:</p>${body}`;
}

/** A message quoted the way Outlook does: a block of header lines, then the text. */
export function outlookQuote(body = "<p>Ciao, ci vediamo lunedì?</p>"): string {
  return `<p><b>Da:</b> Mario Rossi &lt;mario@example.com&gt;<br><b>Inviato:</b> lunedì 2 febbraio 2026 10:00<br><b>A:</b> io@example.com<br><b>Oggetto:</b> Preventivo</p>${body}`;
}
