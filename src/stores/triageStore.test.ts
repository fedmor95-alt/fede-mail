import { describe, it, expect, beforeEach, vi } from "vitest";

const { listeners, settings } = vi.hoisted(() => ({
  listeners: new Set<(entries: unknown[]) => void>(),
  settings: new Map<string, string>(),
}));

vi.mock("@/services/ai/triage", () => ({
  triageKey: (accountId: string, threadId: string) => `${accountId}\u0000${threadId}`,
  onTriageResults: (listener: (entries: unknown[]) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getTriageForThreads: vi.fn(),
  getPriorityThreads: vi.fn(),
  dismissPriorityThread: vi.fn(),
}));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
}));

import { PRIORITY_COLLAPSED_SETTING, PRIORITY_LIMIT, resetTriageStore, useTriageStore } from "./triageStore";
import { useThreadStore, type Thread } from "./threadStore";
import {
  dismissPriorityThread,
  getPriorityThreads,
  getTriageForThreads,
  triageKey,
  type PriorityThread,
  type TriageEntry,
} from "@/services/ai/triage";

function entry(threadId: string, accountId = "acc1", summary = `Riassunto ${threadId}`): TriageEntry {
  return { accountId, threadId, fingerprint: "t1:1000", summary, priority: "normal", reason: "none" };
}

function found(...entries: TriageEntry[]): Map<string, TriageEntry> {
  return new Map(entries.map((e) => [triageKey(e.accountId, e.threadId), e]));
}

function priority(id: string, accountId = "acc1"): PriorityThread {
  const thread: Thread = {
    id,
    accountId,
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
  };
  return { thread, fingerprint: "t1:1000", triage: { summary: "Chiede una risposta", priority: "high", reason: "reply_needed" } };
}

beforeEach(() => {
  vi.clearAllMocks();
  settings.clear();
  resetTriageStore();
  useThreadStore.setState({ threads: [], threadMap: new Map(), extraThreads: [], searchResults: null });
  vi.mocked(getTriageForThreads).mockResolvedValue(new Map());
  vi.mocked(getPriorityThreads).mockResolvedValue([]);
  vi.mocked(dismissPriorityThread).mockResolvedValue();
});

describe("triageStore", () => {
  describe("loadForThreads", () => {
    it("reads a whole page in one query when the threads are of one account", async () => {
      vi.mocked(getTriageForThreads).mockResolvedValue(found(entry("t1"), entry("t3")));

      await useTriageStore.getState().loadForThreads([
        { id: "t1", accountId: "acc1" },
        { id: "t2", accountId: "acc1" },
        { id: "t3", accountId: "acc1" },
      ]);

      expect(getTriageForThreads).toHaveBeenCalledTimes(1);
      expect(getTriageForThreads).toHaveBeenCalledWith("acc1", ["t1", "t2", "t3"]);
      const { entries } = useTriageStore.getState();
      expect([...entries.keys()]).toEqual([triageKey("acc1", "t1"), triageKey("acc1", "t3")]);
      expect(entries.get(triageKey("acc1", "t1"))?.summary).toBe("Riassunto t1");
    });

    it("asks once per mail account in the unified view, so equal ids of two accounts stay apart", async () => {
      vi.mocked(getTriageForThreads).mockImplementation(async (accountId) =>
        accountId === "acc1" ? found(entry("t1", "acc1", "Del primo")) : found(entry("t1", "acc2", "Del secondo")),
      );

      await useTriageStore.getState().loadForThreads([
        { id: "t1", accountId: "acc1" },
        { id: "t1", accountId: "acc2" },
        { id: "t2", accountId: "acc2" },
      ]);

      expect(getTriageForThreads).toHaveBeenCalledTimes(2);
      expect(getTriageForThreads).toHaveBeenCalledWith("acc1", ["t1"]);
      expect(getTriageForThreads).toHaveBeenCalledWith("acc2", ["t1", "t2"]);
      const { entries } = useTriageStore.getState();
      expect(entries.get(triageKey("acc1", "t1"))?.summary).toBe("Del primo");
      expect(entries.get(triageKey("acc2", "t1"))?.summary).toBe("Del secondo");
    });

    it("makes no query for an empty page", async () => {
      await useTriageStore.getState().loadForThreads([]);
      expect(getTriageForThreads).not.toHaveBeenCalled();
    });

    it("keeps what other pages loaded and drops what is no longer valid for the threads asked about", async () => {
      vi.mocked(getTriageForThreads).mockResolvedValue(found(entry("t1"), entry("t2")));
      await useTriageStore.getState().loadForThreads([
        { id: "t1", accountId: "acc1" },
        { id: "t2", accountId: "acc1" },
      ]);

      // t2 got a new message: its result is gone; t1 was not asked about.
      vi.mocked(getTriageForThreads).mockResolvedValue(found(entry("t3")));
      await useTriageStore.getState().loadForThreads([
        { id: "t2", accountId: "acc1" },
        { id: "t3", accountId: "acc1" },
      ]);

      expect([...useTriageStore.getState().entries.keys()].sort()).toEqual([triageKey("acc1", "t1"), triageKey("acc1", "t3")]);
    });

    it("keeps what it had when the query fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      useTriageStore.getState().applyResults([entry("t1")]);
      vi.mocked(getTriageForThreads).mockRejectedValue(new Error("db locked"));

      await useTriageStore.getState().loadForThreads([{ id: "t1", accountId: "acc1" }]);

      expect(useTriageStore.getState().entries.size).toBe(1);
    });
  });

  describe("results from the background job", () => {
    it("reach the store as soon as they are saved, and move the revision", () => {
      expect(listeners.size).toBe(1);

      for (const listener of listeners) listener([entry("t1"), entry("t2", "acc2")]);

      const state = useTriageStore.getState();
      expect(state.revision).toBe(1);
      expect(state.entries.get(triageKey("acc1", "t1"))?.summary).toBe("Riassunto t1");
      expect(state.entries.get(triageKey("acc2", "t2"))?.accountId).toBe("acc2");
    });

    it("replace an older result of the same thread", () => {
      useTriageStore.getState().applyResults([entry("t1", "acc1", "Prima")]);
      useTriageStore.getState().applyResults([{ ...entry("t1", "acc1", "Dopo"), fingerprint: "t2:2000" }]);

      const state = useTriageStore.getState();
      expect(state.entries.size).toBe(1);
      expect(state.entries.get(triageKey("acc1", "t1"))).toMatchObject({ summary: "Dopo", fingerprint: "t2:2000" });
      expect(state.revision).toBe(2);
    });

    it("change nothing when there are none", () => {
      const before = useTriageStore.getState().entries;
      useTriageStore.getState().applyResults([]);

      expect(useTriageStore.getState().entries).toBe(before);
      expect(useTriageStore.getState().revision).toBe(0);
    });

    it("are kept within a limit, the oldest going first", () => {
      useTriageStore.getState().applyResults(Array.from({ length: 1005 }, (_, i) => entry(`t${i}`)));

      const { entries } = useTriageStore.getState();
      expect(entries.size).toBe(1000);
      expect(entries.has(triageKey("acc1", "t0"))).toBe(false);
      expect(entries.has(triageKey("acc1", "t1004"))).toBe(true);
    });
  });

  describe("loadPriority", () => {
    it("reads at most five threads for the account shown, or for all of them", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("t1"), priority("t2")]);

      await useTriageStore.getState().loadPriority(null);

      expect(PRIORITY_LIMIT).toBe(5);
      expect(getPriorityThreads).toHaveBeenCalledWith(null, 5);
      expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["t1", "t2"]);

      await useTriageStore.getState().loadPriority("acc2");
      expect(getPriorityThreads).toHaveBeenLastCalledWith("acc2", 5);
    });

    it("lets the reading pane find a priority thread the list has not loaded, without adding it to the list", async () => {
      useThreadStore.getState().setThreads([priority("in-lista").thread]);
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("fuori-pagina")]);

      await useTriageStore.getState().loadPriority(null);

      const threads = useThreadStore.getState();
      expect(threads.threadMap.get("fuori-pagina")?.subject).toBe("Oggetto fuori-pagina");
      expect(threads.threads.map((t) => t.id)).toEqual(["in-lista"]);
    });

    it("keeps the answer of the latest request when two overlap", async () => {
      let finishFirst: (items: PriorityThread[]) => void = () => {};
      vi.mocked(getPriorityThreads)
        .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
        .mockResolvedValueOnce([priority("nuovo")]);

      const first = useTriageStore.getState().loadPriority("acc1");
      await useTriageStore.getState().loadPriority("acc2");
      finishFirst([priority("vecchio")]);
      await first;

      expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["nuovo"]);
    });

    it("keeps what it showed when the query fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(getPriorityThreads).mockResolvedValueOnce([priority("t1")]);
      await useTriageStore.getState().loadPriority(null);
      vi.mocked(getPriorityThreads).mockRejectedValueOnce(new Error("db locked"));

      await useTriageStore.getState().loadPriority(null);

      expect(useTriageStore.getState().priority).toHaveLength(1);
    });
  });

  describe("dismissPriority", () => {
    it("takes the thread out at once and remembers it with the thread's fingerprint", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("t1"), priority("t2")]);
      await useTriageStore.getState().loadPriority(null);
      const [first] = useTriageStore.getState().priority;

      const dismissing = useTriageStore.getState().dismissPriority(first!);
      expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["t2"]);
      await dismissing;

      expect(dismissPriorityThread).toHaveBeenCalledWith("acc1", "t1", "t1:1000");
    });

    it("removes only the thread of that account when two accounts share an id", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("t1", "acc1"), priority("t1", "acc2")]);
      await useTriageStore.getState().loadPriority(null);

      await useTriageStore.getState().dismissPriority(useTriageStore.getState().priority[1]!);

      expect(useTriageStore.getState().priority.map((p) => p.thread.accountId)).toEqual(["acc1"]);
      expect(dismissPriorityThread).toHaveBeenCalledWith("acc2", "t1", "t1:1000");
    });

    it("is not undone by a list that was being read at that moment", async () => {
      let finish: (items: PriorityThread[]) => void = () => {};
      vi.mocked(getPriorityThreads).mockResolvedValueOnce([priority("t1")]);
      await useTriageStore.getState().loadPriority(null);
      vi.mocked(getPriorityThreads).mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      const loading = useTriageStore.getState().loadPriority(null);

      await useTriageStore.getState().dismissPriority(useTriageStore.getState().priority[0]!);
      finish([priority("t1")]);
      await loading;

      expect(useTriageStore.getState().priority).toEqual([]);
    });
  });

  describe("the collapsed section", () => {
    it("starts open and is remembered", async () => {
      await useTriageStore.getState().loadPriorityCollapsed();
      expect(useTriageStore.getState().priorityCollapsed).toBe(false);

      useTriageStore.getState().setPriorityCollapsed(true);

      expect(useTriageStore.getState().priorityCollapsed).toBe(true);
      expect(settings.get(PRIORITY_COLLAPSED_SETTING)).toBe("true");

      useTriageStore.getState().setPriorityCollapsed(false);
      expect(settings.get(PRIORITY_COLLAPSED_SETTING)).toBe("false");
    });

    it("comes back as it was left", async () => {
      settings.set(PRIORITY_COLLAPSED_SETTING, "true");

      await useTriageStore.getState().loadPriorityCollapsed();

      expect(useTriageStore.getState().priorityCollapsed).toBe(true);
    });

    it("does not let the saved value undo a click made while it was being read", async () => {
      settings.set(PRIORITY_COLLAPSED_SETTING, "true");

      const loading = useTriageStore.getState().loadPriorityCollapsed();
      useTriageStore.getState().setPriorityCollapsed(false);
      await loading;

      expect(useTriageStore.getState().priorityCollapsed).toBe(false);
    });
  });
});
