import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fallbackNoticeText, resetAiStatusStore, useAiStatusStore, type AiStatusReport } from "./aiStatusStore";

function report(overrides: Partial<AiStatusReport> = {}): AiStatusReport {
  return {
    feature: "thread_summary",
    tier: "interactive",
    servedBy: { accountId: "b", label: "Gemini", kind: "gemini", model: "gemini-3.8-flash" },
    fellBack: true,
    firstLabel: "Claude",
    ...overrides,
  };
}

describe("aiStatusStore", () => {
  beforeEach(() => resetAiStatusStore());
  afterEach(() => vi.useRealTimers());

  it("remembers who answered last without a notice when the first step answered", () => {
    useAiStatusStore.getState().report(report({ fellBack: false }));

    const state = useAiStatusStore.getState();
    expect(state.last).toMatchObject({ feature: "thread_summary", fellBack: false });
    expect(state.notice).toBeNull();
  });

  it("raises a notice when an interactive request fell back", () => {
    useAiStatusStore.getState().report(report());
    expect(useAiStatusStore.getState().notice).toMatchObject({ firstLabel: "Claude" });
  });

  it("stays quiet for automatic jobs", () => {
    useAiStatusStore.getState().report(report({ tier: "background" }));
    expect(useAiStatusStore.getState().notice).toBeNull();
    expect(useAiStatusStore.getState().last?.tier).toBe("background");
  });

  it("does not repeat the same notice at every request", () => {
    vi.useFakeTimers();
    const { report: send, dismissNotice } = useAiStatusStore.getState();

    send(report());
    dismissNotice();
    send(report());
    expect(useAiStatusStore.getState().notice).toBeNull();

    vi.advanceTimersByTime(61_000);
    send(report());
    expect(useAiStatusStore.getState().notice).not.toBeNull();
  });

  it("announces a different fallback straight away", () => {
    const { report: send, dismissNotice } = useAiStatusStore.getState();
    send(report());
    dismissNotice();
    send(report({ servedBy: { accountId: "c", label: "Ollama", kind: "ollama", model: "qwen3" } }));

    expect(useAiStatusStore.getState().notice?.servedBy.label).toBe("Ollama");
  });

  it("writes the notice in plain Italian", () => {
    expect(fallbackNoticeText(report())).toBe(
      "Ha risposto Gemini · gemini-3.8-flash perché Claude non era disponibile",
    );
  });
});
