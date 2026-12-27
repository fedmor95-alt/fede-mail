import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { settings } = vi.hoisted(() => ({ settings: new Map<string, string>() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
}));
vi.mock("@/services/ai/router", () => ({ isAiAvailable: vi.fn().mockResolvedValue(true) }));

import { AiFeatureToggles } from "./AiFeatureToggles";
import { AI_FEATURES } from "@/services/ai/features";

beforeEach(() => {
  settings.clear();
});

describe("AiFeatureToggles", () => {
  it("shows the master switch and one switch per feature, with what each sends", async () => {
    render(<AiFeatureToggles />);

    expect(await screen.findByRole("switch", { name: "Funzioni AI" })).toBeChecked();
    for (const feature of AI_FEATURES) {
      const toggle = screen.getByRole("switch", { name: feature.label });
      // Summaries are made on request, unless one asks for more.
      if (feature.id === "thread_summary") expect(toggle).not.toBeChecked();
      else expect(toggle).toBeChecked();
      expect(screen.getByText(feature.description)).toBeInTheDocument();
    }
    for (const group of ["Lettura", "Scrittura", "Posta in arrivo", "Ricerca"]) {
      expect(screen.getByText(group)).toBeInTheDocument();
    }
  });

  it("saves a feature's switch under its own setting", async () => {
    render(<AiFeatureToggles />);
    const toggle = await screen.findByRole("switch", { name: "Risposte rapide" });

    fireEvent.click(toggle);

    await waitFor(() => expect(settings.get("ai_smart_replies")).toBe("false"));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Risposte rapide" })).not.toBeChecked());

    fireEvent.click(screen.getByRole("switch", { name: "Risposte rapide" }));
    await waitFor(() => expect(settings.get("ai_smart_replies")).toBe("true"));
  });

  it("locks the feature switches while the master switch is off, keeping what each was", async () => {
    settings.set("ai_translation", "false");
    render(<AiFeatureToggles />);

    fireEvent.click(await screen.findByRole("switch", { name: "Funzioni AI" }));

    await waitFor(() => expect(settings.get("ai_enabled")).toBe("false"));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Traduzione dei messaggi" })).toBeDisabled());
    expect(screen.getByRole("switch", { name: "Traduzione dei messaggi" })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Riassunto automatico delle conversazioni lunghe" })).not.toBeChecked();
    expect(settings.has("ai_auto_summarize")).toBe(false);
  });
});
