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

  it("leaves out the words of the request itself: what to do, how many, how recent", () => {
    expect(significantTerms("Riassumi le ultime mail di Rossi")).toEqual(["Rossi"]);
    expect(significantTerms("Dammi tutte le novità di oggi sul progetto Alfa")).toEqual(["novità", "progetto", "Alfa"]);
    expect(significantTerms("Elencami tutto quello che è arrivato ieri riguardo al mutuo")).toEqual(["mutuo"]);
    expect(significantTerms("Give me the latest about something regarding taxes")).toEqual(["taxes"]);
  });

  it("leaves out what an apostrophe leaves of an English contraction", () => {
    expect(significantTerms("what doesn't work with the invoice?")).toEqual(["work", "invoice"]);
    expect(significantTerms("they haven't paid and we won't ship")).toEqual(["paid", "ship"]);
  });

  it("keeps a word written with a capital inside a sentence: it is a name, whatever the list says", () => {
    expect(significantTerms("C'è qualcosa da Will sull'IT?")).toEqual(["Will", "IT"]);
    expect(significantTerms("what doesn't work with the invoice from May?")).toEqual(["work", "invoice", "May"]);
    expect(significantTerms("mi ha scritto la Posta certificata?")).toEqual(["Posta", "certificata"]);
  });

  it("but not at the start of a sentence, where every word has a capital", () => {
    expect(significantTerms("Will the invoice arrive?")).toEqual(["invoice", "arrive"]);
    expect(significantTerms("Ha scritto Rossi? Dimmi cosa vuole. Trova la fattura")).toEqual(["Rossi", "vuole", "fattura"]);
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
