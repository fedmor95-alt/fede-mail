import { describe, it, expect } from "vitest";
import { COMMON_TRANSLATION_TARGETS, fromLanguage, languageName, normalizeLanguage } from "./languageNames";

describe("languageName", () => {
  it("names languages in Italian, lower case", () => {
    expect(languageName("en")).toBe("inglese");
    expect(languageName("de")).toBe("tedesco");
    expect(languageName("fr")).toBe("francese");
    expect(languageName("it")).toBe("italiano");
    expect(languageName("EN-us")).toBe("inglese");
  });

  it("can name them in another language", () => {
    expect(languageName("it", "en")).toBe("italian");
    expect(languageName("en", "fr")).toBe("anglais");
  });

  it("gives back what it cannot name", () => {
    expect(languageName("")).toBe("");
    expect(languageName("not a language")).toBe("not a language");
  });
});

describe("fromLanguage", () => {
  it("uses the right Italian preposition", () => {
    expect(fromLanguage("en")).toBe("dall'inglese");
    expect(fromLanguage("uk")).toBe("dall'ucraino");
    expect(fromLanguage("de")).toBe("dal tedesco");
    expect(fromLanguage("fr")).toBe("dal francese");
    expect(fromLanguage("ja")).toBe("dal giapponese");
    expect(fromLanguage("es")).toBe("dallo spagnolo");
    expect(fromLanguage("sv")).toBe("dallo svedese");
  });
});

describe("normalizeLanguage", () => {
  it("keeps the primary code, lower case", () => {
    expect(normalizeLanguage("en-US")).toBe("en");
    expect(normalizeLanguage(" IT ")).toBe("it");
    expect(normalizeLanguage("pt_BR")).toBe("pt");
  });

  it("returns nothing for what is not a code", () => {
    expect(normalizeLanguage(null)).toBe("");
    expect(normalizeLanguage("english")).toBe("");
    expect(normalizeLanguage("e")).toBe("");
    expect(normalizeLanguage("<b>")).toBe("");
  });
});

describe("COMMON_TRANSLATION_TARGETS", () => {
  it("starts with Italian and holds only codes that have a name", () => {
    expect(COMMON_TRANSLATION_TARGETS[0]).toBe("it");
    for (const lang of COMMON_TRANSLATION_TARGETS) expect(languageName(lang)).not.toBe(lang);
  });
});
