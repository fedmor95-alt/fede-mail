import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

const { listeners } = vi.hoisted(() => ({ listeners: new Set<() => void>() }));

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));

import { useAiFeature } from "./useAiFeature";
import { isAiFeatureUsable } from "@/services/ai/features";
import { notifyAiConfigChanged } from "@/services/ai/configEvents";

beforeEach(() => {
  vi.clearAllMocks();
  listeners.clear();
});

describe("useAiFeature", () => {
  it("is false until the answer is known, then follows it", async () => {
    vi.mocked(isAiFeatureUsable).mockResolvedValue(true);

    const { result } = renderHook(() => useAiFeature("thread_summary"));

    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(isAiFeatureUsable).toHaveBeenCalledWith("thread_summary");
  });

  it("follows a switch flipped in the settings", async () => {
    vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
    const { result } = renderHook(() => useAiFeature("smart_replies"));
    await waitFor(() => expect(result.current).toBe(true));

    vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
    act(() => listeners.forEach((l) => l()));

    await waitFor(() => expect(result.current).toBe(false));
  });

  it("follows accounts being added or removed", async () => {
    vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
    const { result } = renderHook(() => useAiFeature("smart_replies"));
    await act(async () => {});
    expect(result.current).toBe(false);

    vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
    act(() => notifyAiConfigChanged());

    await waitFor(() => expect(result.current).toBe(true));
  });

  it("is false when the check fails, and stops listening when unmounted", async () => {
    vi.mocked(isAiFeatureUsable).mockRejectedValue(new Error("db closed"));
    const { result, unmount } = renderHook(() => useAiFeature("nl_search"));
    await act(async () => {});
    expect(result.current).toBe(false);

    unmount();
    expect(listeners.size).toBe(0);
  });
});
