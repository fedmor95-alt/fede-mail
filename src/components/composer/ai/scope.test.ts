import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { Fragment } from "@tiptap/pm/model";
import {
  findOwnText,
  fragmentToPlainText,
  hasFormatting,
  hideInlineLeaves,
  isInOwnArea,
  isListItemRange,
  rangeToPlainText,
  replacementRange,
  showInlineLeaves,
  trimToWritten,
  wholeListItems,
} from "./scope";
import { createTestEditor, flatReplyQuote, forwardQuote, outlookQuote, positionOf, replyQuote } from "./testEditor";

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

describe("the app's own quotation", () => {
  it("is a block of its own in the document, and is written back as the app builds it", () => {
    const { doc } = open(`<p>ciao</p>${replyQuote()}`).state;

    expect(doc.child(doc.childCount - 1).type.name).toBe("quotedMessage");
    const html = editor.getHTML();
    expect(html).toContain('data-quoted-message=""');
    // The line on its left is still there in the message that is sent.
    expect(html).toMatch(/<div data-quoted-message="" style="[^"]*border-left:\s*2px solid/);
    expect(html).toMatch(/style="[^"]*padding-left:\s*12px/);

    // A draft saved with it opens with the block again.
    const again = createTestEditor(html);
    expect(again.state.doc.child(again.state.doc.childCount - 1).type.name).toBe("quotedMessage");
    expect(again.getHTML()).toBe(html);
    again.destroy();
  });

  it("stays out of the user's text when the user types on its first line", () => {
    open(`<p>ciao mario</p>${replyQuote()}`);
    // "Il 1/2/2026, … ha scritto:" no longer reads as the line a program writes.
    editor.commands.insertContentAt(positionOf(editor, "Il 1/2/2026"), "vedi sotto: ");
    editor.commands.insertContentAt(positionOf(editor, "ha scritto:") + "ha scritto:".length, " ecco");

    const { doc } = editor.state;
    const own = findOwnText(doc);
    expect(own.text && rangeToPlainText(doc, own.text)).toBe("ciao mario");
    expect(own.endsAt).toBe("quote");
    expect(isInOwnArea(doc, positionOf(editor, "Ciao, ci vediamo"), positionOf(editor, "Ciao, ci vediamo") + 4)).toBe(false);
  });

  it("stays out of the user's text when its first line is deleted", () => {
    const quote = '<div style="border-left:2px solid #ccc;padding-left:12px;margin-left:0;color:#666"><p>Ciao, ci vediamo lunedì?</p><p>Mario</p></div>';
    expect(ownTextOf(`<p>ciao mario</p>${quote}`)).toBe("ciao mario");
    expect(ownTextOf(quote)).toBeNull();
  });

  it("keeps its first line out of the user's text when a Backspace at its start lifts it out of the block", () => {
    open(`<p>ciao mario</p>${replyQuote()}`);
    editor.commands.setTextSelection(positionOf(editor, "Il 1/2/2026"));
    editor.commands.keyboardShortcut("Backspace");

    const { doc } = editor.state;
    // The line is a paragraph of the document now, right above what is left of the block.
    const line = positionOf(editor, "Il 1/2/2026");
    expect(doc.resolve(line).depth).toBe(1);
    const own = findOwnText(doc);
    expect(own.text && rangeToPlainText(doc, own.text)).toBe("ciao mario");
    expect(isInOwnArea(doc, line, line + 10)).toBe(false);
    expect(isInOwnArea(doc, positionOf(editor, "ciao mario"), positionOf(editor, "ciao mario") + 4)).toBe(true);
  });

  it("leaves what is written under it to the user", () => {
    const { doc } = open(`<p>Rispondo sopra.</p>${replyQuote()}<p>E anche sotto.</p>`).state;
    const own = findOwnText(doc);

    expect(own.areas).toHaveLength(2);
    expect(own.text && rangeToPlainText(doc, own.text)).toBe("Rispondo sopra.");
    const below = positionOf(editor, "E anche sotto.");
    expect(isInOwnArea(doc, below, below + 5)).toBe(true);
    // Not across the quoted message, and not inside it.
    expect(isInOwnArea(doc, positionOf(editor, "Rispondo"), below + 5)).toBe(false);
    expect(isInOwnArea(doc, positionOf(editor, "Mario"), positionOf(editor, "Mario") + 5)).toBe(false);
  });

  it("finds the user's text under it when nothing is written above", () => {
    const { doc } = open(`${replyQuote()}<p>Rispondo qui sotto.</p>`).state;
    const own = findOwnText(doc);

    expect(own.text && rangeToPlainText(doc, own.text)).toBe("Rispondo qui sotto.");
    // A draft still goes at the top, above the quoted message.
    expect(own.area.from).toBe(0);
  });

  it("does not take a sentence of the user's for the start of a quoted message", () => {
    // With the app's block in the document, no line the user types is read as one.
    expect(ownTextOf(`<p>Il 1/2/2026, 10:00, il fornitore ha scritto:</p><p>consegna a marzo</p>${replyQuote()}`)).toBe(
      "Il 1/2/2026, 10:00, il fornitore ha scritto:\n\nconsegna a marzo",
    );
  });
});

describe("a quotation the document does not mark", () => {
  it("is told by the line a mail program writes above it", () => {
    expect(ownTextOf(`<p>ciao mario</p>${flatReplyQuote()}`)).toBe("ciao mario");
    expect(ownTextOf("<p>ok</p><p>On Mon, Feb 2, 2026 at 10:15 AM Mario Rossi &lt;mario@example.com&gt; wrote:</p><p>hello</p>")).toBe("ok");
    expect(ownTextOf("<p>ok</p><p>Il giorno lun 2 feb 2026 alle ore 10:15 Mario Rossi &lt;mario@example.com&gt; ha scritto:</p><p>ciao</p>")).toBe("ok");
    expect(ownTextOf("<p>ok</p><p>Am 02.02.2026 um 10:15 schrieb Mario Rossi:</p><p>hallo</p>")).toBe("ok");
  });

  it("is not seen in a sentence of the user's that only starts and ends like that line", () => {
    const text = "<p>Il 12 marzo il fornitore ha scritto:</p><p>consegna entro fine mese, e io ho risposto di sì.</p>";
    expect(ownTextOf(text)).toBe("Il 12 marzo il fornitore ha scritto:\n\nconsegna entro fine mese, e io ho risposto di sì.");
    expect(ownTextOf("<p>On the whole I agree with what Anna wrote:</p><p>we should wait.</p>")).toBe(
      "On the whole I agree with what Anna wrote:\n\nwe should wait.",
    );
  });

  it("is told by the block of header lines Outlook writes above it", () => {
    const { doc } = open(`<p>Va bene, grazie.</p>${outlookQuote()}`).state;
    const own = findOwnText(doc);

    expect(own.text && rangeToPlainText(doc, own.text)).toBe("Va bene, grazie.");
    expect(own.endsAt).toBe("quote");
    const quoted = positionOf(editor, "Ciao, ci vediamo");
    expect(isInOwnArea(doc, quoted, quoted + 4)).toBe(false);
    expect(isInOwnArea(doc, positionOf(editor, "Mario Rossi"), positionOf(editor, "Mario Rossi") + 5)).toBe(false);
  });

  it("is told by header lines written one paragraph each, in English too", () => {
    const quote =
      "<p>From: Mario Rossi &lt;mario@example.com&gt;</p><p>Sent: Monday, February 2, 2026 10:00 AM</p><p>To: io@example.com</p><p>Subject: Quotation</p><p>Hello there</p>";
    expect(ownTextOf(`<p>Thanks, fine by me.</p>${quote}`)).toBe("Thanks, fine by me.");
    expect(ownTextOf(quote)).toBeNull();
  });

  it("does not take a lone «Da:» line of the user's for a header block", () => {
    expect(ownTextOf("<p>Da: lunedì siamo chiusi</p><p>ci sentiamo martedì</p>")).toBe(
      "Da: lunedì siamo chiusi\n\nci sentiamo martedì",
    );
  });
});

describe("trimToWritten", () => {
  it("leaves out the paragraph boundary a selection was dragged over, and its blank ends", () => {
    const { doc } = open("<p>Prima frase.</p><p>Seconda frase.</p>").state;
    const first = positionOf(editor, "Prima");
    const second = positionOf(editor, "Seconda");

    // To the very start of the second paragraph: only the first is written in it.
    expect(trimToWritten(doc, { from: first, to: second })).toEqual({ from: first, to: first + "Prima frase.".length });
    // From the very end of the first paragraph: only the second.
    expect(trimToWritten(doc, { from: second - 2, to: second + 7 })).toEqual({ from: second, to: second + 7 });
    expect(trimToWritten(doc, { from: second - 2, to: second })).toBeNull();
  });
});

describe("lists", () => {
  const LIST = "<p>prima</p><ol><li><p>uno</p></li><li><p>due</p></li><li><p>tre</p></li></ol><p>dopo</p>";

  it("grows a range over two items to the whole items, and leaves a range in one item alone", () => {
    const { doc } = open(LIST).state;
    const due = positionOf(editor, "due");
    const tre = positionOf(editor, "tre");

    const grown = wholeListItems(doc, { from: due + 1, to: tre + 2 });
    expect(isListItemRange(doc, grown)).toBe(true);
    expect(doc.textBetween(grown.from, grown.to, "|")).toBe("due|tre");
    expect(replacementRange(doc, grown)).toEqual(grown);

    expect(wholeListItems(doc, { from: due, to: due + 2 })).toEqual({ from: due, to: due + 2 });
    expect(isListItemRange(doc, { from: due, to: due + 2 })).toBe(false);
  });

  it("reads items cut out of a list as a list, numbered as they were", () => {
    const { doc } = open(LIST).state;
    const grown = wholeListItems(doc, { from: positionOf(editor, "due"), to: positionOf(editor, "tre") + 3 });

    expect(rangeToPlainText(doc, grown)).toBe("2. due\n3. tre");
  });

  it("grows the end of a range that runs from a paragraph into a list to the whole item", () => {
    const { doc } = open(LIST).state;
    const range = wholeListItems(doc, { from: positionOf(editor, "prima"), to: positionOf(editor, "due") + 1 });

    expect(rangeToPlainText(doc, range)).toBe("prima\n\n1. uno\n2. due");
  });
});

describe("images as tokens", () => {
  it("puts a token in place of each image and the image back in place of the token", () => {
    const { doc, schema } = open('<p>prima <img src="https://example.com/a.png"> dopo <img src="https://example.com/b.png"></p>').state;
    const leaves: Parameters<typeof showInlineLeaves>[1] = [];
    const hidden = hideInlineLeaves(doc.content, schema, leaves);

    expect(fragmentToPlainText(hidden)).toBe("prima [img-1] dopo [img-2]");
    expect(leaves.map((leaf) => leaf.attrs.src)).toEqual(["https://example.com/a.png", "https://example.com/b.png"]);

    const shown = new Set<number>();
    const back = showInlineLeaves(hidden, leaves, shown);
    expect(back.eq(doc.content)).toBe(true);
    expect(shown.size).toBe(2);
  });

  it("reports the images whose token is no longer in the text", () => {
    const { doc, schema } = open('<p>prima <img src="https://example.com/a.png"> dopo</p>').state;
    const leaves: Parameters<typeof showInlineLeaves>[1] = [];
    hideInlineLeaves(doc.content, schema, leaves);

    const shown = new Set<number>();
    const text = Fragment.from(schema.nodes.paragraph!.create(null, schema.text("prima e dopo")));
    showInlineLeaves(text, leaves, shown);
    expect(shown.size).toBe(0);
  });
});
