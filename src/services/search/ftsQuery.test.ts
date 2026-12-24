import { describe, it, expect } from "vitest";
import { ftsMatchAll, ftsMatchAny, ftsMatchPhrase, likeContains, splitFreeText } from "./ftsQuery";

describe("splitFreeText", () => {
  it("splits on spaces and tells apart the words too short for the index", () => {
    expect(splitFreeText("la fattura di marzo")).toEqual({ terms: ["fattura", "marzo"], shortTerms: ["la", "di"] });
  });

  it("keeps a quoted phrase whole", () => {
    expect(splitFreeText(`"saldo  finale" rossi "ab"`)).toEqual({
      terms: ["saldo finale", "rossi"],
      shortTerms: ["ab"],
    });
  });

  it("drops the punctuation around a word, not the one inside it", () => {
    expect(splitFreeText("(rossi), mario@rossi.it! fattura-2026.pdf. «ciao» l'ordine?").terms).toEqual([
      "rossi",
      "mario@rossi.it",
      "fattura-2026.pdf",
      "ciao",
      "l'ordine",
    ]);
  });

  it("survives quote marks that are not closed and words that are only punctuation", () => {
    expect(splitFreeText(`dice "ciao`)).toEqual({ terms: ["dice", "ciao"], shortTerms: [] });
    expect(splitFreeText(`... ?! "" " "`)).toEqual({ terms: [], shortTerms: [] });
    expect(splitFreeText("")).toEqual({ terms: [], shortTerms: [] });
  });

  it("lists each term once, whatever its case", () => {
    expect(splitFreeText("Rossi rossi ROSSI di Di").terms).toEqual(["Rossi"]);
    expect(splitFreeText("Rossi rossi ROSSI di Di").shortTerms).toEqual(["di"]);
  });

  it("counts characters, not bytes: three letters with accents are enough", () => {
    expect(splitFreeText("già più è").terms).toEqual(["già", "più"]);
    expect(splitFreeText("già più è").shortTerms).toEqual(["è"]);
  });
});

describe("ftsMatchAll / ftsMatchAny", () => {
  it("quotes every term and doubles the quote marks inside", () => {
    expect(ftsMatchAll(["a@b.it", "x-y"])).toBe(`"a@b.it" AND "x-y"`);
    expect(ftsMatchAny(["uno", "due tre"])).toBe(`"uno" OR "due tre"`);
    expect(ftsMatchAll([`di"ce`])).toBe(`"di""ce"`);
  });

  it("puts the text as typed in front, so exact matches rank first", () => {
    expect(ftsMatchAll(["fattura", "marzo"], "fattura  di marzo")).toBe(
      `"fattura di marzo" OR ("fattura" AND "marzo")`,
    );
    // Nothing to put in front when the whole text is too short for the index.
    expect(ftsMatchAll(["abc"], "ab")).toBe(`"abc"`);
    expect(ftsMatchAll([], "qualcosa")).toBe("");
  });

  it("writes the text as typed as one phrase, when the index can find it", () => {
    expect(ftsMatchPhrase("  la   fattura ")).toBe(`"la fattura"`);
    expect(ftsMatchPhrase(`dice "ciao`)).toBe(`"dice ciao"`);
    expect(ftsMatchPhrase("ab")).toBeNull();
    expect(ftsMatchPhrase(`""`)).toBeNull();
  });
});

describe("likeContains", () => {
  it("takes the wildcards literally", () => {
    expect(likeContains("5%")).toBe("%5\\%%");
    expect(likeContains("a_")).toBe("%a\\_%");
    expect(likeContains("\\")).toBe("%\\\\%");
  });
});
