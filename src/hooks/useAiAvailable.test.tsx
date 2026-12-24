import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

const { listeners } = vi.hoisted(() => ({ listeners: new Set<() => void>() }));

vi.mock("@/services/ai/features", () => ({
  onAiFeaturesChanged: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));
vi.mock("@/services/ai/router", () => ({ isAiAvailable: vi.fn() }));

import { useAiAvailable } from "./useAiAvailable";
import { isAiAvailable } from "@/services/ai/router";
import { notifyAiConfigChanged } from "@/services/ai/configEvents";

beforeEach(() => {
  vi.clearAllMocks();
  listeners.clear();
});

describe("useAiAvailable", () => {
  it("is false until known, then says whether AI can answer on request", async () => {
    vi.mocked(isAiAvailable).mockResolvedValue(true);

    const { result } = renderHook(() => useAiAvailable());

    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(isAiAvailable).toHaveBeenCalledWith("interactive");
  });

  it("follows the master switch and the accounts while the view stays open", async () => {
    vi.mocked(isAiAvailable).mockResolvedValue(true);
    const { result } = renderHook(() => useAiAvailable());
    await waitFor(() => expect(result.current).toBe(true));

    vi.mocked(isAiAvailable).mockResolvedValue(false);
    act(() => listeners.forEach((l) => l()));
    await waitFor(() => expect(result.current).toBe(false));

    vi.mocked(isAiAvailable).mockResolvedValue(true);
    act(() => notifyAiConfigChanged());
    await waitFor(() => expect(result.current).toBe(true));
  });

  it("is false when the check fails, and stops listening when unmounted", async () => {
    vi.mocked(isAiAvailable).mockRejectedValue(new Error("db locked"));
    const { result, unmount } = renderHook(() => useAiAvailable());
    await act(async () => {});
    expect(result.current).toBe(false);

    unmount();
    expect(listeners.size).toBe(0);
  });
});
