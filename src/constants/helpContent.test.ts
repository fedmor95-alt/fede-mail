import { describe, it, expect } from "vitest";
import {
  HELP_CATEGORIES,
  CONTEXTUAL_TIPS,
  getAllCards,
  getCategoryById,
} from "./helpContent";
import { AI_WRITING_SHORTCUT_KEYS, ASSISTANT_SHORTCUT, EDITOR_SHORTCUTS, SHORTCUTS } from "./shortcuts";
import { AI_FEATURES } from "@/services/ai/features";

const VALID_SETTINGS_TABS = [
  "general", "notifications", "composing", "mail-rules", "people",
  "accounts", "shortcuts", "ai", "about",
];

describe("helpContent", () => {
  it("every category has a unique id", () => {
    const ids = HELP_CATEGORIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every category has at least 1 card", () => {
    for (const cat of HELP_CATEGORIES) {
      expect(cat.cards.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("every card has non-empty title, summary, and description", () => {
    for (const cat of HELP_CATEGORIES) {
      for (const card of cat.cards) {
        expect(card.title.trim().length).toBeGreaterThan(0);
        expect(card.summary.trim().length).toBeGreaterThan(0);
        expect(card.description.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("summary is shorter than description for every card", () => {
    for (const cat of HELP_CATEGORIES) {
      for (const card of cat.cards) {
        expect(card.summary.length).toBeLessThan(card.description.length);
      }
    }
  });

  // Addresses and numbers inside a sentence do go to the model: see translation.test.ts.
  it("does not promise that addresses, links and numbers are never sent for translation", () => {
    const card = getAllCards().find((c) => c.id === "ai-translation");
    expect(card?.description).not.toMatch(/Indirizzi, link e numeri non vengono mandati/);
    expect(card?.description).toContain("quelli dentro una frase vanno al modello");
  });

  it("says that what starts by itself on opening a message counts in the daily limit", () => {
    const text = (id: string) => {
      const card = getAllCards().find((c) => c.id === id);
      return [card?.description, ...(card?.tips ?? []).map((tip) => tip.text)].join(" ");
    };
    for (const id of ["ai-background-jobs", "thread-summaries", "ai-translation", "smart-replies"]) {
      expect(text(id)).toMatch(/limite/);
    }
  });

  it("no duplicate card IDs across all categories", () => {
    const allCards = getAllCards();
    const ids = allCards.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("all relatedSettingsTab values map to valid settings tab IDs", () => {
    const allCards = getAllCards();
    for (const card of allCards) {
      if (card.relatedSettingsTab) {
        expect(VALID_SETTINGS_TABS).toContain(card.relatedSettingsTab);
      }
    }
  });

  it("all contextual tip helpTopic values map to valid category IDs", () => {
    const categoryIds = new Set(HELP_CATEGORIES.map((c) => c.id));
    for (const [, tip] of Object.entries(CONTEXTUAL_TIPS)) {
      expect(categoryIds.has(tip.helpTopic)).toBe(true);
    }
  });

  it("getCategoryById returns correct category", () => {
    const cat = getCategoryById("composing");
    expect(cat?.label).toBe("Scrittura e invio");
  });

  it("getCategoryById returns undefined for unknown ID", () => {
    expect(getCategoryById("nonexistent")).toBeUndefined();
  });

  it("getAllCards includes category metadata on each card", () => {
    const allCards = getAllCards();
    for (const card of allCards) {
      expect(card.categoryId).toBeTruthy();
      expect(card.categoryLabel).toBeTruthy();
    }
  });
});

describe("the AI help", () => {
  const ai = HELP_CATEGORIES.find((c) => c.id === "ai-features");
  const text = (ai?.cards ?? [])
    .flatMap((card) => [card.title, card.summary, card.description, ...(card.tips ?? []).map((tip) => tip.text)])
    .join("\n");

  it("names every feature switch as the settings name it", () => {
    for (const feature of AI_FEATURES) {
      expect(text.toLowerCase()).toContain(feature.label.toLowerCase());
    }
    expect(text).toContain("«Funzioni AI»");
  });

  it("shows only shortcuts that exist, with the keys they have", () => {
    const bindings = new Set([...SHORTCUTS, EDITOR_SHORTCUTS].flatMap((c) => c.items).map((item) => item.keys));
    const shown = (ai?.cards ?? []).flatMap((card) => card.tips ?? []).flatMap((tip) => (tip.shortcut ? [tip.shortcut] : []));
    expect(shown).toEqual(expect.arrayContaining([ASSISTANT_SHORTCUT, AI_WRITING_SHORTCUT_KEYS, "i"]));
    for (const shortcut of shown) expect(bindings.has(shortcut)).toBe(true);
  });

  it("covers accounts, the two lines, each feature and how to turn everything off", () => {
    expect(ai?.cards.map((card) => card.id)).toEqual([
      "ai-overview",
      "ai-accounts",
      "ai-fallback-line",
      "ai-background-jobs",
      "ai-list-summaries-priority",
      "thread-summaries",
      "ai-translation",
      "ai-natural-search",
      "ai-assistant-panel",
      "ai-compose",
      "smart-replies",
      "auto-drafts",
      "ask-inbox",
      "ai-switches",
    ]);
  });

  it("says nothing of what no longer exists, anywhere in the help", () => {
    const all = JSON.stringify([HELP_CATEGORIES, CONTEXTUAL_TIPS]);
    expect(all).not.toMatch(/\bIA\b/);
    expect(all).not.toMatch(/Copilot|GitHub Models|provider IA|provider AI|Assistente IA|GPT-4o|Haiku 4\.5/i);
  });
});
