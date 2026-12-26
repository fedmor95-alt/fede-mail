import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AiFallbackNotice } from "./AiFallbackNotice";
import { resetAiStatusStore, useAiStatusStore } from "@/stores/aiStatusStore";

function fallBack() {
  act(() => {
    useAiStatusStore.getState().report({
      feature: "thread_summary",
      tier: "interactive",
      servedBy: { accountId: "b", label: "Gemini", kind: "gemini", model: "gemini-3.8-flash" },
      fellBack: true,
      first: { accountId: "a", label: "Claude", model: "claude-haiku-5-5" },
    });
  });
}

describe("AiFallbackNotice", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetAiStatusStore();
  });
  afterEach(() => vi.useRealTimers());

  it("shows nothing until a request falls back", () => {
    const { container } = render(<AiFallbackNotice />);
    expect(container).toBeEmptyDOMElement();
  });

  it("says who answered and why, then goes away by itself", () => {
    render(<AiFallbackNotice />);
    fallBack();

    expect(screen.getByRole("status")).toHaveTextContent(
      "Ha risposto Gemini · Gemini 3.8 Flash perché Claude non era disponibile",
    );

    act(() => {
      vi.advanceTimersByTime(7_100);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("takes its own line instead of covering what is under it", () => {
    render(<AiFallbackNotice />);
    fallBack();
    expect(screen.getByRole("status").className).not.toMatch(/\b(?:fixed|absolute)\b/);
  });

  it("closes on click", () => {
    render(<AiFallbackNotice />);
    fallBack();

    fireEvent.click(screen.getByRole("status"));

    expect(screen.queryByRole("status")).toBeNull();
  });
});
