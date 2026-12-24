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
