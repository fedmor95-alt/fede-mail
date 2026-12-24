import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { findOwnText, hasFormatting, isInOwnArea, rangeToPlainText, replacementRange } from "./scope";
import { createTestEditor, forwardQuote, positionOf, replyQuote } from "./testEditor";

let editor: Editor;

function open(content: string): Editor {
  editor = createTestEditor(content);
  return editor;
}

function ownTextOf(content: string): string | null {
  const { doc } = open(content).state;
  const own = findOwnText(doc);
  return own.text ? rangeToPlainText(doc, own.text) : null;
}

afterEach(() => {
  editor?.destroy();
  document.body.innerHTML = "";
});

describe("findOwnText", () => {
  it("takes the whole document of a new message", () => {
    const { doc } = open("<p>Buongiorno,</p><p>le scrivo per il preventivo.</p>").state;
    const own = findOwnText(doc);

    expect(own.endsAt).toBeNull();
    expect(own.area).toEqual({ from: 0, to: doc.content.size });
    expect(rangeToPlainText(doc, own.text!)).toBe("Buongiorno,\n\nle scrivo per il preventivo.");
  });

  it("finds nothing written in an empty message", () => {
    expect(findOwnText(open("").state.doc).text).toBeNull();
    expect(findOwnText(open("<p>   </p><p><br></p>").state.doc).text).toBeNull();
  });

  it("stops at the reply quotation the app puts in the composer", () => {
    const { doc } = open(`<p>Va bene lunedì.</p><p>A presto</p>${replyQuote()}`).state;
    const own = findOwnText(doc);

    expect(own.endsAt).toBe("quote");
    expect(rangeToPlainText(doc, own.text!)).toBe("Va bene lunedì.\n\nA presto");
    expect(own.area.to).toBeLessThan(positionOf(editor, "Il 1/2/2026"));
    expect(own.area.to).toBeLessThan(positionOf(editor, "Ciao, ci vediamo"));
  });

  it("finds nothing of the user's in a reply that only holds the quotation", () => {
    expect(ownTextOf(replyQuote())).toBeNull();
    expect(findOwnText(editor.state.doc).endsAt).toBe("quote");
  });

  it("stops at the quotation line when the quoted message is plain text in the same paragraph", () => {
    expect(ownTextOf(`<p>Grazie mille.</p>${replyQuote("solo testo semplice")}`)).toBe("Grazie mille.");
  });

  it("keeps the user's text and leaves out a forwarded message that shares its paragraph", () => {
    // The app's forward opens with line breaks, not paragraphs: what the user
    // types on top is in the same paragraph as the "Messaggio inoltrato" line.
    const { doc } = open(`Ti giro questo, dimmi cosa ne pensi.${forwardQuote()}`).state;
    const own = findOwnText(doc);

    expect(doc.firstChild?.textContent).toContain("Messaggio inoltrato");
    expect(own.endsAt).toBe("quote");
    expect(rangeToPlainText(doc, own.text!)).toBe("Ti giro questo, dimmi cosa ne pensi.");
    expect(own.area.to).toBe(positionOf(editor, "---------- Messaggio inoltrato"));
  });

  it("finds nothing of the user's in a forward with nothing typed", () => {
    expect(ownTextOf(forwardQuote())).toBeNull();
  });

  it("stops at a quote block", () => {
    expect(ownTextOf("<p>Rispondo sotto.</p><blockquote><p>Testo citato</p></blockquote><p>Dopo</p>")).toBe(
      "Rispondo sotto.",
    );
    expect(findOwnText(editor.state.doc).endsAt).toBe("quote");
  });

  it.each([
    "On Mon, Feb 2, 2026 at 10:15 AM Mario Rossi <mario@example.com> wrote:",
    "Le lun. 2 févr. 2026 à 10:15, Mario Rossi <mario@example.com> a écrit :",
    "Am 02.02.2026 um 10:15 schrieb Mario Rossi:",
    "El 2 feb 2026, a las 10:15, Mario Rossi escribió:",
    "-----Original Message-----",
    "---------- Forwarded message ---------",
  ])("recognises the quotation line %s", (line) => {
    const escaped = line.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    expect(ownTextOf(`<p>My answer.</p><p>${escaped}</p><p>Quoted words</p>`)).toBe("My answer.");
    expect(findOwnText(editor.state.doc).endsAt).toBe("quote");
  });

  it("stops at a signature written in the document", () => {
    expect(ownTextOf("<p>Ci sentiamo domani.</p><p>--<br>Federico Bianchi<br>Tel. 02 123456</p>")).toBe(
      "Ci sentiamo domani.",
    );
    expect(findOwnText(editor.state.doc).endsAt).toBe("signature");

    expect(ownTextOf("<p>Ok, grazie.</p><p>Inviato da iPhone</p>")).toBe("Ok, grazie.");
    expect(ownTextOf("<p>Ok, thanks.</p><p>Sent from my iPhone</p>")).toBe("Ok, thanks.");
  });

  it("stops at whichever comes first, the signature or the quotation", () => {
    const { doc } = open(`<p>Confermo.</p><p>-- <br>Federico</p>${replyQuote()}`).state;
    const own = findOwnText(doc);

    expect(own.endsAt).toBe("signature");
    expect(rangeToPlainText(doc, own.text!)).toBe("Confermo.");
  });

  it("does not take ordinary sentences for a quotation line", () => {
    expect(ownTextOf("<p>Il cliente ha scritto: va bene così.</p><p>Il preventivo è pronto.</p>")).toBe(
      "Il cliente ha scritto: va bene così.\n\nIl preventivo è pronto.",
    );
    expect(ownTextOf("<p>Mario ha scritto:</p><p>ci vediamo</p>")).toBe("Mario ha scritto:\n\nci vediamo");
    expect(ownTextOf("<p>Prezzo -- da confermare</p>")).toBe("Prezzo -- da confermare");
    expect(findOwnText(editor.state.doc).endsAt).toBeNull();
  });

  it("leaves the empty lines around the user's text out of it", () => {
    const { doc } = open(`<p></p><p>  Una riga.  </p><p></p>${replyQuote()}`).state;
    const own = findOwnText(doc);
    const start = positionOf(editor, "Una riga.");

    expect(own.text).toEqual({ from: start, to: start + "Una riga.".length });
  });
});

describe("isInOwnArea", () => {
  it("accepts a selection in the user's text and refuses one that touches the quotation", () => {
    const { doc } = open(`<p>Va bene lunedì alle dieci.</p>${replyQuote()}`).state;
    const own = positionOf(editor, "Va bene");
    const quoted = positionOf(editor, "Ciao, ci vediamo");

    expect(isInOwnArea(doc, own, own + 10)).toBe(true);
    expect(isInOwnArea(doc, quoted, quoted + 10)).toBe(false);
    expect(isInOwnArea(doc, own, quoted + 4)).toBe(false);
  });
});

describe("rangeToPlainText", () => {
  it("writes paragraphs, line breaks and lists as plain text", () => {
    const { doc } = open(
      "<p>Primo<br>stessa riga dopo</p><ul><li><p>uno</p></li><li><p>due</p></li></ul><ol><li><p>alfa</p></li><li><p>beta</p></li></ol><p><strong>Fine</strong> qui</p>",
    ).state;

    expect(rangeToPlainText(doc, { from: 0, to: doc.content.size })).toBe(
      "Primo\nstessa riga dopo\n\n- uno\n- due\n\n1. alfa\n2. beta\n\nFine qui",
    );
  });

  it("gives just the selected words of a paragraph", () => {
    const { doc } = open("<p>uno due tre</p>").state;
    const from = positionOf(editor, "due");

    expect(rangeToPlainText(doc, { from, to: from + 3 })).toBe("due");
  });
});

describe("hasFormatting", () => {
  it("is false for plain paragraphs and true for marks, headings and images", () => {
    const whole = (content: string, options?: { lists?: boolean }) => {
      const { doc } = open(content).state;
      return hasFormatting(doc, { from: 0, to: doc.content.size }, options);
    };

    expect(whole("<p>uno</p><p>due<br>tre</p>")).toBe(false);
    expect(whole("<p>uno <strong>due</strong></p>")).toBe(true);
    expect(whole('<p>vedi <a href="https://example.com">qui</a></p>')).toBe(true);
    expect(whole("<h2>Titolo</h2><p>testo</p>")).toBe(true);
    expect(whole("<ul><li><p>uno</p></li></ul>")).toBe(false);
    expect(whole("<ul><li><p>uno</p></li></ul>", { lists: true })).toBe(true);
  });
});

describe("replacementRange", () => {
  it("leaves a range inside one paragraph as it is", () => {
    const { doc } = open("<p>uno due tre</p>").state;
    const from = positionOf(editor, "due");

    expect(replacementRange(doc, { from, to: from + 3 })).toEqual({ from, to: from + 3 });
  });

  it("grows a range that covers whole paragraphs to the paragraphs themselves", () => {
    const { doc } = open(`<p>Primo.</p><p>Secondo.</p>${replyQuote()}`).state;
    const own = findOwnText(doc).text!;
    const first = doc.child(0);
    const second = doc.child(1);

    expect(replacementRange(doc, own)).toEqual({ from: 0, to: first.nodeSize + second.nodeSize });
  });

  it("keeps the end where the text ends when the last paragraph goes on", () => {
    const { doc } = open(`Mio testo.<br>Ancora mio.${forwardQuote()}`).state;
    const own = findOwnText(doc).text!;

    // One paragraph holds both the user's lines and the forwarded message.
    expect(replacementRange(doc, own)).toEqual(own);
  });
});
