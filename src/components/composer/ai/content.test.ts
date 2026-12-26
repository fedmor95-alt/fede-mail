import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { aiTextToHtml, htmlToFragment, replaceRangeWith } from "./content";
import { createTestEditor, positionOf } from "./testEditor";

let editor: Editor;

afterEach(() => {
  editor?.destroy();
  document.body.innerHTML = "";
});

describe("aiTextToHtml", () => {
  it("makes a paragraph of each block and a line break of each new line", () => {
    expect(aiTextToHtml("Buongiorno,\n\nprima riga\nseconda riga\n\n\nSaluti")).toBe(
      "<p>Buongiorno,</p><p>prima riga<br>seconda riga</p><p>Saluti</p>",
    );
  });

  it("makes lists of lines that start with a dash or a number", () => {
    expect(aiTextToHtml("Ecco i punti:\n- uno\n- due\n\n1. alfa\n2) beta")).toBe(
      "<p>Ecco i punti:</p><ul><li><p>uno</p></li><li><p>due</p></li></ul><ol><li><p>alfa</p></li><li><p>beta</p></li></ol>",
    );
  });

  it("keeps a line that only looks like a list item as the line it is", () => {
    // A date, and the dash in front of a name that closes a message.
    expect(aiTextToHtml("Ci vediamo il\n3. marzo alle 10")).toBe("<p>Ci vediamo il<br>3. marzo alle 10</p>");
    expect(aiTextToHtml("3. marzo alle 10 va bene")).toBe("<p>3. marzo alle 10 va bene</p>");
    expect(aiTextToHtml("A presto\n\n- Federico")).toBe("<p>A presto</p><p>- Federico</p>");
    expect(aiTextToHtml("Grazie,\n- Federico")).toBe("<p>Grazie,<br>- Federico</p>");
  });

  it("makes a list of one line when the text being rewritten is itself a list", () => {
    expect(aiTextToHtml("- uno solo", { singleItemLists: true })).toBe("<ul><li><p>uno solo</p></li></ul>");
    expect(aiTextToHtml("2. il secondo", { singleItemLists: true })).toBe('<ol start="2"><li><p>il secondo</p></li></ol>');
  });

  it("keeps the numbers of a list that does not start at one", () => {
    expect(aiTextToHtml("3. terzo\n4. quarto")).toBe('<ol start="3"><li><p>terzo</p></li><li><p>quarto</p></li></ol>');
    expect(aiTextToHtml("1. primo\n2. secondo")).toBe("<ol><li><p>primo</p></li><li><p>secondo</p></li></ol>");
  });

  it("returns nothing for blank text", () => {
    expect(aiTextToHtml("")).toBe("");
    expect(aiTextToHtml(" \n\n \n")).toBe("");
  });

  it("turns any markup a model writes into text", () => {
    const html = aiTextToHtml('Ciao <img src=x onerror="alert(1)"> <script>alert(2)</script> <b>grassetto</b>');

    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");

    editor = createTestEditor("<p>prima</p>");
    const fragment = htmlToFragment(html, editor.schema);
    expect(fragment.childCount).toBe(1);
    expect(fragment.firstChild?.textContent).toBe(
      'Ciao <img src=x onerror="alert(1)"> <script>alert(2)</script> <b>grassetto</b>',
    );
    fragment.descendants((node) => {
      expect(["paragraph", "text"]).toContain(node.type.name);
      expect(node.marks).toHaveLength(0);
    });
  });
});

describe("replaceRangeWith", () => {
  function replace(content: string, from: number, to: number, text: string) {
    const tr = editor.state.tr;
    const range = replaceRangeWith(tr, { from, to }, htmlToFragment(aiTextToHtml(text), editor.schema));
    editor.view.dispatch(tr);
    return range;
  }

  it("keeps a sentence rewritten in the middle of a paragraph in that paragraph", () => {
    editor = createTestEditor("<p>uno due tre</p>");
    const from = positionOf(editor, "due");

    const range = replace("", from, from + 3, "DUE E MEZZO");

    expect(editor.getHTML()).toBe("<p>uno DUE E MEZZO tre</p>");
    expect(editor.state.doc.textBetween(range.from, range.to)).toBe("DUE E MEZZO");
  });

  it("splits the paragraph only where the new text has a new paragraph", () => {
    editor = createTestEditor("<p>uno due tre</p>");
    const from = positionOf(editor, "due");

    const range = replace("", from, from + 3, "A\n\nB");

    expect(editor.getHTML()).toBe("<p>uno A</p><p>B tre</p>");
    expect(editor.state.doc.textBetween(range.from, range.to, "|")).toBe("A|B");
  });

  it("puts paragraphs in place of whole paragraphs", () => {
    editor = createTestEditor("<p>uno</p><p>due</p><p>resto</p>");
    const end = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize;

    const range = replace("", 0, end, "A\n\nB\n\nC");

    expect(editor.getHTML()).toBe("<p>A</p><p>B</p><p>C</p><p>resto</p>");
    expect(editor.state.doc.textBetween(range.from, range.to, "|")).toBe("A|B|C");
  });

  it("writes at the cursor of an empty paragraph without touching what follows", () => {
    editor = createTestEditor("<p></p><p>Il 1/2/2026, Mario ha scritto:</p><p>citato</p>");

    const range = replace("", 1, 1, "Ciao Mario,\n\nva bene.");

    expect(editor.getHTML()).toBe("<p>Ciao Mario,</p><p>va bene.</p><p>Il 1/2/2026, Mario ha scritto:</p><p>citato</p>");
    expect(editor.state.doc.textBetween(range.from, range.to, "|")).toBe("Ciao Mario,|va bene.");
  });

  it("writes a list after the text it follows", () => {
    editor = createTestEditor("<p>uno due</p>");
    const from = positionOf(editor, "due");

    replace("", from, from + 3, "ecco:\n- a\n- b");

    // The last, empty paragraph is the editor's own: it keeps one after a list.
    expect(editor.getHTML()).toBe("<p>uno ecco:</p><ul><li><p>a</p></li><li><p>b</p></li></ul><p></p>");
  });
});

describe("replaceRangeWith in a list", () => {
  function listEditor() {
    editor = createTestEditor("<p>prima</p><ol start=\"4\"><li><p>uno</p></li><li><p>due</p></li><li><p>tre</p></li></ol><p>dopo</p>");
    return editor;
  }

  /** From before the item that holds `first` to after the item that holds `last`. */
  function items(first: string, last: string) {
    const { doc } = editor.state;
    const $from = doc.resolve(positionOf(editor, first));
    const $to = doc.resolve(positionOf(editor, last));
    return { from: $from.before($from.depth - 1), to: $to.after($to.depth - 1) };
  }

  it("puts items in place of items, in the same list, and keeps its kind and its numbers", () => {
    listEditor();
    const tr = editor.state.tr;
    const range = replaceRangeWith(tr, items("due", "tre"), htmlToFragment(aiTextToHtml("- DUE\n- TRE\n- QUATTRO"), editor.schema));
    editor.view.dispatch(tr);

    expect(editor.getHTML()).toBe(
      '<p>prima</p><ol start="4"><li><p>uno</p></li><li><p>DUE</p></li><li><p>TRE</p></li><li><p>QUATTRO</p></li></ol><p>dopo</p>',
    );
    // The stretch returned is the new items: the next piece of text replaces them again.
    expect(editor.state.doc.textBetween(range.from, range.to, "|")).toBe("DUE|TRE|QUATTRO");
  });

  it("makes an item of each paragraph when the new text is not written as a list", () => {
    listEditor();
    const tr = editor.state.tr;
    replaceRangeWith(tr, items("uno", "due"), htmlToFragment(aiTextToHtml("alfa\n\nbeta"), editor.schema));
    editor.view.dispatch(tr);

    expect(editor.getHTML()).toBe(
      '<p>prima</p><ol start="4"><li><p>alfa</p></li><li><p>beta</p></li><li><p>tre</p></li></ol><p>dopo</p>',
    );
  });
});
