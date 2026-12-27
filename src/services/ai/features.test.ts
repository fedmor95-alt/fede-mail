import { describe, it, expect, beforeEach, vi } from "vitest";

const { settings } = vi.hoisted(() => ({ settings: new Map<string, string>() }));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
}));
vi.mock("./router", () => ({ isAiAvailable: vi.fn() }));

import {
  AI_FEATURES,
  AI_FEATURE_GROUPS,
  getAiFeature,
  getAiFeatureStates,
  isAiFeatureEnabled,
  isAiFeatureUsable,
  onAiFeaturesChanged,
  setAiFeatureEnabled,
  setAiMasterEnabled,
  switchedOffReason,
  type AiFeatureId,
} from "./features";
import { isAiAvailable } from "./router";

beforeEach(() => {
  vi.clearAllMocks();
  settings.clear();
  vi.mocked(isAiAvailable).mockResolvedValue(true);
});

describe("AI feature registry", () => {
  it("lists every feature once, each with its own setting", () => {
    const ids = AI_FEATURES.map((f) => f.id);
    expect([...ids].sort()).toEqual(
      [
        "assistant_panel",
        "auto_categorize",
        "auto_draft",
        "inline_writing",
        "list_summaries",
        "nl_search",
        "priority_inbox",
        "smart_labels",
        "smart_replies",
        "thread_summary",
        "translation",
        "writing_style",
      ].sort(),
    );
    expect(new Set(AI_FEATURES.map((f) => f.settingKey)).size).toBe(AI_FEATURES.length);
  });

  it("keeps the setting keys the app already used", () => {
    const key = (id: AiFeatureId) => getAiFeature(id).settingKey;
    expect(key("thread_summary")).toBe("ai_auto_summarize");
    expect(key("auto_draft")).toBe("ai_auto_draft_enabled");
    expect(key("writing_style")).toBe("ai_writing_style_enabled");
    expect(key("auto_categorize")).toBe("ai_auto_categorize");
    expect(key("translation")).toBe("ai_translation");
    expect(key("list_summaries")).toBe("ai_list_summaries");
    expect(key("priority_inbox")).toBe("ai_priority_inbox");
    expect(key("assistant_panel")).toBe("ai_assistant_panel");
    expect(key("inline_writing")).toBe("ai_inline_writing");
    expect(key("nl_search")).toBe("ai_nl_search");
  });

  it("describes each feature with a label and one Italian sentence", () => {
    for (const feature of AI_FEATURES) {
      expect(feature.label.length).toBeGreaterThan(5);
      expect(feature.description).toMatch(/modello/);
      expect(feature.description.trim().endsWith(".")).toBe(true);
      expect(AI_FEATURE_GROUPS.map((g) => g.id)).toContain(feature.group);
    }
    expect(getAiFeature("thread_summary").label).toBe("Riassunto automatico delle conversazioni lunghe");
  });

  it("sends automatic features to the background line and the rest to the interactive one", () => {
    const background = AI_FEATURES.filter((f) => f.tier === "background").map((f) => f.id).sort();
    expect(background).toEqual([
      "auto_categorize",
      "auto_draft",
      "list_summaries",
      "priority_inbox",
      "smart_labels",
      "writing_style",
    ]);
  });

  it("is on by default, off when its switch says false", async () => {
    expect(await isAiFeatureEnabled("smart_replies")).toBe(true);
    settings.set("ai_smart_replies", "false");
    expect(await isAiFeatureEnabled("smart_replies")).toBe(false);
    settings.set("ai_smart_replies", "true");
    expect(await isAiFeatureEnabled("smart_replies")).toBe(true);
  });

  it("has a switch for smart labels: an automatic job, on until the user turns it off", async () => {
    const feature = getAiFeature("smart_labels");
    expect(feature).toMatchObject({ settingKey: "ai_smart_labels", tier: "background", defaultOn: true });
    expect(feature.label).toBe("Etichette smart");

    expect(await isAiFeatureUsable("smart_labels")).toBe(true);
    expect(isAiAvailable).toHaveBeenLastCalledWith("background");
    await setAiFeatureEnabled("smart_labels", false);
    expect(await isAiFeatureUsable("smart_labels")).toBe(false);
  });

  it("makes no summary by itself until the user asks for it", async () => {
    expect(await isAiFeatureEnabled("thread_summary")).toBe(false);
    await setAiFeatureEnabled("thread_summary", true);
    expect(await isAiFeatureEnabled("thread_summary")).toBe(true);
  });

  it("is always off when the master switch is off", async () => {
    settings.set("ai_enabled", "false");
    settings.set("ai_auto_summarize", "true");

    for (const feature of AI_FEATURES) {
      expect(await isAiFeatureEnabled(feature.id)).toBe(false);
    }
  });

  it("is usable only with an account on the line that serves it", async () => {
    vi.mocked(isAiAvailable).mockImplementation(async (tier) => tier === "interactive");

    expect(await isAiFeatureUsable("smart_replies")).toBe(true);
    expect(await isAiFeatureUsable("auto_draft")).toBe(false);
    expect(isAiAvailable).toHaveBeenLastCalledWith("background");
  });

  it("does not look for an account when the switch is off, and never throws", async () => {
    settings.set("ai_translation", "false");
    expect(await isAiFeatureUsable("translation")).toBe(false);
    expect(isAiAvailable).not.toHaveBeenCalled();

    vi.mocked(isAiAvailable).mockRejectedValue(new Error("db closed"));
    expect(await isAiFeatureUsable("smart_replies")).toBe(false);
  });

  it("saves switches and tells open views", async () => {
    const listener = vi.fn();
    const stop = onAiFeaturesChanged(listener);

    await setAiFeatureEnabled("nl_search", false);
    await setAiMasterEnabled(false);
    stop();
    await setAiMasterEnabled(true);

    expect(settings.get("ai_nl_search")).toBe("false");
    expect(settings.get("ai_enabled")).toBe("true");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("reports each switch as set, whatever the master switch says", async () => {
    settings.set("ai_enabled", "false");
    settings.set("ai_priority_inbox", "false");

    const states = await getAiFeatureStates();

    expect(states.master).toBe(false);
    expect(states.features.priority_inbox).toBe(false);
    expect(states.features.thread_summary).toBe(false);
    expect(Object.keys(states.features)).toHaveLength(AI_FEATURES.length);
  });
});

describe("switchedOffReason", () => {
  it("wants the master switch and at least one of the switches", async () => {
    const both = ["list_summaries", "priority_inbox"] as const;
    expect(await switchedOffReason(both)).toBeNull();
    settings.set("ai_list_summaries", "false");
    expect(await switchedOffReason(both)).toBeNull();
    settings.set("ai_priority_inbox", "false");
    expect(await switchedOffReason(both)).toBe("La funzione «Riassunti nell'elenco» è spenta nelle impostazioni.");
    expect(await switchedOffReason([])).toBeNull();

    settings.set("ai_enabled", "false");
    expect(await switchedOffReason([])).toMatch(/^Le funzioni AI sono spente/);
  });
});
