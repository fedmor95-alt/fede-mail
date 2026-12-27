import { describe, it, expect } from "vitest";
import {
  AI_WRITING_SHORTCUT_KEYS,
  ASSISTANT_SHORTCUT,
  EDITOR_SHORTCUTS,
  SHORTCUTS,
  getDefaultKeyMap,
  formatShortcut,
} from "./shortcuts";
import { AI_WRITING_SHORTCUT, AI_WRITING_SHORTCUT_LABEL } from "@/components/composer/ai/aiWritingExtension";

describe("SHORTCUTS", () => {
  it("has at least 3 categories (Navigation, Actions, App)", () => {
    expect(SHORTCUTS.length).toBeGreaterThanOrEqual(3);

    const categoryNames = SHORTCUTS.map((c) => c.category);
    expect(categoryNames).toContain("Navigazione");
    expect(categoryNames).toContain("Azioni");
    expect(categoryNames).toContain("App");
  });

  it("each category has items with keys and desc", () => {
    for (const category of SHORTCUTS) {
      expect(category.category).toBeDefined();
      expect(category.items.length).toBeGreaterThan(0);

      for (const item of category.items) {
        expect(item).toHaveProperty("id");
        expect(item).toHaveProperty("keys");
        expect(item).toHaveProperty("desc");
      }
    }
  });

  it("all shortcuts have non-empty id, keys and descriptions", () => {
    for (const category of SHORTCUTS) {
      for (const item of category.items) {
        expect(item.id.trim().length).toBeGreaterThan(0);
        expect(item.keys.trim().length).toBeGreaterThan(0);
        expect(item.desc.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("all shortcut IDs are unique", () => {
    const ids = SHORTCUTS.flatMap((c) => c.items.map((i) => i.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("getDefaultKeyMap returns map of all shortcuts", () => {
    const map = getDefaultKeyMap();
    const allIds = SHORTCUTS.flatMap((c) => c.items.map((i) => i.id));
    for (const id of allIds) {
      expect(map[id]).toBeDefined();
    }
  });
});

describe("formatShortcut", () => {
  it("leaves bindings untouched outside macOS", () => {
    expect(formatShortcut("Ctrl+Shift+R", false)).toBe("Ctrl+Shift+R");
    expect(formatShortcut("CmdOrCtrl+Shift+M", false)).toBe("CmdOrCtrl+Shift+M");
  });

  it("uses the Apple notation on macOS", () => {
    expect(formatShortcut("Ctrl+N", true)).toBe("⌘N");
    expect(formatShortcut("Ctrl+Shift+R", true)).toBe("⇧⌘R");
    expect(formatShortcut("Ctrl+Shift++", true)).toBe("⇧⌘+");
    expect(formatShortcut("Ctrl+Shift+-", true)).toBe("⇧⌘-");
    expect(formatShortcut("Ctrl+Enter", true)).toBe("⌘↩");
    expect(formatShortcut("CmdOrCtrl+Shift+M", true)).toBe("⇧⌘M");
    expect(formatShortcut("Shift+U", true)).toBe("⇧U");
  });

  it("keeps plain keys and sequences readable on macOS", () => {
    expect(formatShortcut("j", true)).toBe("j");
    expect(formatShortcut("?", true)).toBe("?");
    expect(formatShortcut("g then i", true)).toBe("g then i");
    expect(formatShortcut("Backspace", true)).toBe("⌫");
  });
});

describe("the assistant's shortcut", () => {
  const items = SHORTCUTS.flatMap((c) => c.items);

  it("is registered in the App group, with the binding shown on its button", () => {
    const app = SHORTCUTS.find((c) => c.category === "App");
    const item = app?.items.find((i) => i.id === "app.toggleAssistant");
    expect(item).toEqual({ id: "app.toggleAssistant", keys: ASSISTANT_SHORTCUT, desc: "Mostra/nascondi l'assistente" });
    expect(ASSISTANT_SHORTCUT).toBe("Ctrl+Shift+Y");
    expect(getDefaultKeyMap()["app.toggleAssistant"]).toBe("Ctrl+Shift+Y");
  });

  it("is a binding no other shortcut uses", () => {
    const bindings = items.flatMap((i) => [i.keys, ...(i.alt ? [i.alt] : [])]).map((b) => b.toLowerCase());
    expect(bindings.filter((b) => b === ASSISTANT_SHORTCUT.toLowerCase())).toHaveLength(1);
    // And every default binding is still unique.
    expect(new Set(bindings).size).toBe(bindings.length);
  });
});

describe("the shortcuts of the editors", () => {
  const registered = SHORTCUTS.flatMap((c) => c.items).flatMap((i) => [i.keys, ...(i.alt ? [i.alt] : [])]);

  it("lists «Scrivi con l'AI» with the keys the editor is bound to and its buttons show", () => {
    expect(EDITOR_SHORTCUTS.items).toContainEqual({ id: "editor.aiWriting", keys: "Ctrl+H", desc: "Scrivi con l'AI" });
    expect(AI_WRITING_SHORTCUT_LABEL).toBe(AI_WRITING_SHORTCUT_KEYS);
    // "Mod-h" is how the editor writes the same keys.
    expect(AI_WRITING_SHORTCUT.replace("Mod-", "Ctrl+").toLowerCase()).toBe(AI_WRITING_SHORTCUT_KEYS.toLowerCase());
  });

  it("use keys no shortcut of the app uses, and are not offered for rebinding", () => {
    const taken = new Set(registered.map((b) => b.toLowerCase()));
    for (const item of EDITOR_SHORTCUTS.items) {
      expect(taken.has(item.keys.toLowerCase())).toBe(false);
      expect(getDefaultKeyMap()[item.id]).toBeUndefined();
    }
  });
});
