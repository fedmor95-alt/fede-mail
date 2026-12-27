import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("@/services/ai/triage", () => ({
  triageKey: (accountId: string, threadId: string) => `${accountId}\u0000${threadId}`,
  onTriageResults: () => () => {},
  getTriageForThreads: vi.fn(),
  getPriorityThreads: vi.fn(),
  dismissPriorityThread: vi.fn(),
}));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => {}) }));

import { useListSummaries } from "./useListSummaries";
import { isAiFeatureUsable } from "@/services/ai/features";
import { getTriageForThreads, triageKey, type TriageEntry } from "@/services/ai/triage";
import { resetTriageStore, useTriageStore } from "@/stores/triageStore";
import type { Thread } from "@/stores/threadStore";

function thread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    accountId: "acc1",
    subject: `Oggetto ${id}`,
    snippet: "Anteprima",
    lastMessageAt: 1000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isPinned: false,
    isMuted: false,
    hasAttachments: false,
    labelIds: ["INBOX"],
    fromName: "Anna",
    fromAddress: "anna@studio.it",
    ...overrides,
  };
}

function entry(threadId: string, overrides: Partial<TriageEntry> = {}): TriageEntry {
  return { accountId: "acc1", threadId, fingerprint: "t1:1000", threadState: "t1:1000", summary: `Riassunto ${threadId}`, priority: "normal", reason: "none", ...overrides };
}

function saved(...entries: TriageEntry[]) {
  vi.mocked(getTriageForThreads).mockImplementation(
    async (accountId, ids) =>
      new Map(
        entries
          .filter((e) => (accountId === null || e.accountId === accountId) && ids.includes(e.threadId))
          .map((e) => [triageKey(e.accountId, e.threadId), e]),
      ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTriageStore();
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  saved();
});

describe("useListSummaries", () => {
  it("loads the summaries of the whole page with one query, not one per row", async () => {
    saved(entry("t1"), entry("t3"));
    const page = Array.from({ length: 50 }, (_, i) => thread(`t${i}`));

    const { result } = renderHook(() => useListSummaries(page));

    await waitFor(() => expect(result.current.size).toBe(2));
    expect(result.current.get("t1")).toBe("Riassunto t1");
    expect(result.current.get("t3")).toBe("Riassunto t3");
    expect(result.current.has("t2")).toBe(false);
    expect(getTriageForThreads).toHaveBeenCalledTimes(1);
    expect(vi.mocked(getTriageForThreads).mock.calls[0]?.[1]).toHaveLength(50);
    expect(isAiFeatureUsable).toHaveBeenCalledWith("list_summaries");
  });

  it("gives nothing and reads nothing when the feature is off", async () => {
    vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
    useTriageStore.getState().applyResults([entry("t1")]);

    const { result } = renderHook(() => useListSummaries([thread("t1")]));
    await act(async () => {});

    expect(result.current.size).toBe(0);
    expect(getTriageForThreads).not.toHaveBeenCalled();
  });

  it("does not read again when the list re-renders with the same threads", async () => {
    saved(entry("t1"));
    const { result, rerender } = renderHook(({ threads }) => useListSummaries(threads), {
      initialProps: { threads: [thread("t1"), thread("t2")] },
    });
    await waitFor(() => expect(result.current.size).toBe(1));

    rerender({ threads: [thread("t1", { isRead: true }), thread("t2")] });
    await act(async () => {});

    expect(getTriageForThreads).toHaveBeenCalledTimes(1);
  });

  it("reads again when the page changes", async () => {
    saved(entry("t1"), entry("t3"));
    const { result, rerender } = renderHook(({ threads }) => useListSummaries(threads), {
      initialProps: { threads: [thread("t1")] },
    });
    await waitFor(() => expect(result.current.size).toBe(1));

    rerender({ threads: [thread("t1"), thread("t3")] });

    await waitFor(() => expect(result.current.get("t3")).toBe("Riassunto t3"));
    expect(getTriageForThreads).toHaveBeenCalledTimes(2);
  });

  it("shows what the background job has just saved, without a new query", async () => {
    const { result } = renderHook(() => useListSummaries([thread("t1"), thread("t2")]));
    await waitFor(() => expect(getTriageForThreads).toHaveBeenCalledTimes(1));
    expect(result.current.size).toBe(0);

    act(() => useTriageStore.getState().applyResults([entry("t2", { summary: "Appena arrivato" })]));

    expect(result.current.get("t2")).toBe("Appena arrivato");
    expect(getTriageForThreads).toHaveBeenCalledTimes(1);
  });

  it("asks the database again when a listed thread changes, and drops the line a new message made out of date", async () => {
    saved(entry("t1"), entry("t2"));
    const { result, rerender } = renderHook(({ threads }) => useListSummaries(threads), {
      initialProps: { threads: [thread("t1"), thread("t2")] },
    });
    await waitFor(() => expect(result.current.size).toBe(2));

    // A message arrived in "t1": its saved triage no longer matches, so the query does not return it.
    saved(entry("t2"));
    rerender({ threads: [thread("t1", { messageCount: 2, lastMessageAt: 2000 }), thread("t2")] });

    await waitFor(() => expect(result.current.has("t1")).toBe(false));
    expect(result.current.get("t2")).toBe("Riassunto t2");
    expect(getTriageForThreads).toHaveBeenCalledTimes(2);
  });

  it("keeps the line, without a blink, when the thread changed only because the user saved a draft in it", async () => {
    saved(entry("t1"));
    const seen: boolean[] = [];
    const { result, rerender } = renderHook(
      ({ threads }) => {
        const summaries = useListSummaries(threads);
        seen.push(summaries.has("t1"));
        return summaries;
      },
      { initialProps: { threads: [thread("t1")] } },
    );
    await waitFor(() => expect(result.current.size).toBe(1));
    seen.length = 0;

    // The draft is one more message of the thread; the triage is still the one of the mail received.
    saved(entry("t1", { threadState: "t2:2000" }));
    rerender({ threads: [thread("t1", { messageCount: 2, lastMessageAt: 2000 })] });
    await waitFor(() => expect(getTriageForThreads).toHaveBeenCalledTimes(2));
    await act(async () => {});

    expect(result.current.get("t1")).toBe("Riassunto t1");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(false);
  });

  it("does not show a line the background job wrote for an earlier state of the thread", async () => {
    const { result } = renderHook(() => useListSummaries([thread("t1", { messageCount: 2, lastMessageAt: 2000 })]));
    await waitFor(() => expect(getTriageForThreads).toHaveBeenCalledTimes(1));
    await act(async () => {});

    // The job read the thread before its second message arrived.
    act(() => useTriageStore.getState().applyResults([entry("t1", { threadState: "t1:1000" })]));

    expect(result.current.has("t1")).toBe(false);
  });

  it("keeps threads of two mail accounts apart in the unified view", async () => {
    saved(entry("a", { accountId: "acc1", summary: "Del primo" }), entry("b", { accountId: "acc2", summary: "Del secondo" }));
    const threads = [thread("a", { accountId: "acc1" }), thread("b", { accountId: "acc2" }), thread("c", { accountId: "acc2" })];

    const { result } = renderHook(() => useListSummaries(threads));

    await waitFor(() => expect(result.current.size).toBe(2));
    expect(result.current.get("a")).toBe("Del primo");
    expect(result.current.get("b")).toBe("Del secondo");
    // One query per mail account, each with that account's threads.
    expect(getTriageForThreads).toHaveBeenCalledTimes(2);
    expect(getTriageForThreads).toHaveBeenCalledWith("acc1", ["a"]);
    expect(getTriageForThreads).toHaveBeenCalledWith("acc2", ["b", "c"]);
  });

  it("does not give a thread the summary of another account's thread with the same id", async () => {
    useTriageStore.getState().applyResults([entry("t1", { accountId: "acc2", summary: "Di un altro account" })]);

    const { result } = renderHook(() => useListSummaries([thread("t1", { accountId: "acc1" })]));
    await act(async () => {});

    expect(result.current.has("t1")).toBe(false);
  });
});
