import { describe, it, expect } from "vitest";
import { isStopWord, significantTerms, withoutStopWords } from "./stopWords";

describe("significantTerms", () => {
  it("keeps the words that say what the mail is about, in Italian", () => {
    expect(significantTerms("Quando arriva il pacco di Amazon?")).toEqual(["pacco", "Amazon"]);
    expect(significantTerms("Trovami le fatture che mi ha mandato Rossi")).toEqual(["fatture", "Rossi"]);
  });

  it("and in English", () => {
    expect(significantTerms("What did Anna say about the invoice?")).toEqual(["Anna", "say", "invoice"]);
    expect(significantTerms("Show me the emails from the bank")).toEqual(["bank"]);
  });

  it("splits elisions and drops what is left of the article", () => {
    expect(significantTerms("Dov'è la conferma dell'ordine all'hotel?")).toEqual(["conferma", "ordine", "hotel"]);
    expect(significantTerms("qual è l’importo")).toEqual(["importo"]);
  });

  it("keeps addresses, file names and numbers whole", () => {
    expect(significantTerms("la mail di mario.rossi@example.it con preventivo-2026.pdf, 1.250 euro.")).toEqual([
      "mario.rossi@example.it",
      "preventivo-2026.pdf",
      "1.250",
      "euro",
    ]);
  });

  it("lists each word once and ignores single characters", () => {
    expect(significantTerms("Rossi e rossi, a ROSSI x")).toEqual(["Rossi"]);
  });

  it("gives nothing for a question made only of words that say nothing", () => {
    expect(significantTerms("che cosa?")).toEqual([]);
    expect(significantTerms("   ")).toEqual([]);
  });
});

describe("isStopWord / withoutStopWords", () => {
  it("ignores case", () => {
    expect(isStopWord("Che")).toBe(true);
    expect(isStopWord("THE")).toBe(true);
    expect(isStopWord("fattura")).toBe(false);
  });

  it("filters a list of terms", () => {
    expect(withoutStopWords(["quando", "arriva", "pacco", "from", "amazon"])).toEqual(["pacco", "amazon"]);
  });
});
