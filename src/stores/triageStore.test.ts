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

import { PRIORITY_COLLAPSED_SETTING, PRIORITY_LIMIT, followThreadActions, resetTriageStore, useTriageStore } from "./triageStore";
import { clearPendingRemovals, useThreadStore, type Thread } from "./threadStore";
import {
  dismissPriorityThread,
  getPriorityThreads,
  getTriageForThreads,
  triageKey,
  type PriorityThread,
  type TriageEntry,
} from "@/services/ai/triage";

function entry(threadId: string, accountId = "acc1", summary = `Riassunto ${threadId}`): TriageEntry {
  return { accountId, threadId, fingerprint: "t1:1000", threadState: "t1:1000", summary, priority: "normal", reason: "none" };
}

function found(...entries: TriageEntry[]): Map<string, TriageEntry> {
  return new Map(entries.map((e) => [triageKey(e.accountId, e.threadId), e]));
}

function priority(id: string, accountId = "acc1", isRead = false): PriorityThread {
  const thread: Thread = {
    id,
    accountId,
    subject: `Oggetto ${id}`,
    snippet: "Anteprima",
    lastMessageAt: 1000,
    messageCount: 1,
    isRead,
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
  clearPendingRemovals();
  useThreadStore.setState({ threads: [], threadMap: new Map(), extraThreads: [], searchResults: null, selectedThreadId: null });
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
      const options = { readFilter: "all", exclude: expect.any(Function) };
      expect(getPriorityThreads).toHaveBeenCalledWith(null, 5, expect.any(Number), options);
      expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["t1", "t2"]);

      await useTriageStore.getState().loadPriority("acc2", "unread");
      expect(getPriorityThreads).toHaveBeenLastCalledWith("acc2", 5, expect.any(Number), { ...options, readFilter: "unread" });
    });

    it("keeps the thread open in the reader known when it leaves the section", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValueOnce([priority("aperta"), priority("altra")]);
      await useTriageStore.getState().loadPriority(null);
      // The user opens it from the section: it is nowhere in the list.
      useThreadStore.getState().selectThread("aperta");

      // Newer threads push it out of the five (or it was answered, or set aside).
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("nuova")]);
      await useTriageStore.getState().loadPriority(null);
      // ...and the list reloads, which rebuilds what the reader can find.
      useThreadStore.getState().setThreads([priority("in-lista").thread]);

      expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["nuova"]);
      expect(useThreadStore.getState().threadMap.get("aperta")?.subject).toBe("Oggetto aperta");
      expect(useThreadStore.getState().threadMap.has("altra")).toBe(false);

      // Once the user moves on, it is let go.
      useThreadStore.getState().selectThread("in-lista");
      await useTriageStore.getState().loadPriority(null);
      useThreadStore.getState().setThreads([priority("in-lista").thread]);
      expect(useThreadStore.getState().threadMap.has("aperta")).toBe(false);
    });

    it("shows as read a thread the user has just opened, even when the database is read before the write lands", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("appena-letta")]);
      await useTriageStore.getState().loadPriority(null);
      useThreadStore.getState().updateThread("appena-letta", { isRead: true });

      // The reload still finds it unread in the database.
      await useTriageStore.getState().loadPriority(null);

      expect(useTriageStore.getState().priority[0]?.thread.isRead).toBe(true);
      expect(useThreadStore.getState().threadMap.get("appena-letta")?.isRead).toBe(true);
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

    it("fills the free place with the next thread waiting, for the same account and filter", async () => {
      const six = ["t1", "t2", "t3", "t4", "t5", "t6"].map((id) => priority(id));
      vi.mocked(getPriorityThreads).mockResolvedValueOnce(six.slice(0, 5));
      await useTriageStore.getState().loadPriority("acc1", "unread");
      vi.mocked(getPriorityThreads).mockResolvedValue(six.slice(1));

      await useTriageStore.getState().dismissPriority(useTriageStore.getState().priority[0]!);

      expect(getPriorityThreads).toHaveBeenCalledTimes(2);
      expect(getPriorityThreads).toHaveBeenLastCalledWith("acc1", 5, expect.any(Number), { readFilter: "unread", exclude: expect.any(Function) });
      expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["t2", "t3", "t4", "t5", "t6"]);
    });

    it("removes only the thread of that account when two accounts share an id", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValueOnce([priority("t1", "acc1"), priority("t1", "acc2")]);
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("t1", "acc1")]);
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

  describe("followThreadActions", () => {
    /** What the store asked the query to leave out, at its latest read. */
    const excluded = (id: string) => vi.mocked(getPriorityThreads).mock.lastCall?.[3]?.exclude?.("acc1", id);

    it("takes an archived, deleted or moved thread out at once, and the next one waiting comes in", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValueOnce([priority("t1"), priority("t2")]);
      await useTriageStore.getState().loadPriority(null);
      const stop = followThreadActions();
      // The database still has "t1" in the inbox: the archive is sent when the undo window closes.
      vi.mocked(getPriorityThreads).mockImplementation(async (_account, _limit, _now, options) =>
        [priority("t1"), priority("t2"), priority("t3")].filter((item) => !options?.exclude?.("acc1", item.thread.id)),
      );

      useThreadStore.getState().removeThread("t1");

      expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["t2"]);
      await vi.waitFor(() => expect(useTriageStore.getState().priority.map((p) => p.thread.id)).toEqual(["t2", "t3"]));
      expect(useThreadStore.getState().threadMap.has("t1")).toBe(false);
      stop();
    });

    it("does not bring the thread back when a sync ends inside the undo window, and does after an undo", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("t1"), priority("t2")]);
      await useTriageStore.getState().loadPriority(null);
      const stop = followThreadActions();
      useThreadStore.getState().removeThreads(["t1"]);
      await vi.waitFor(() => expect(getPriorityThreads).toHaveBeenCalledTimes(2));

      // A sync ends: the section reads again, and the reader's copy with it.
      await useTriageStore.getState().loadPriority(null);
      expect(excluded("t1")).toBe(true);
      expect(excluded("t2")).toBe(false);
      expect(useThreadStore.getState().threadMap.has("t1")).toBe(false);

      // Ctrl+Z.
      clearPendingRemovals(["t1"]);
      await useTriageStore.getState().loadPriority(null);
      expect(excluded("t1")).toBe(false);
      expect(useThreadStore.getState().threadMap.has("t1")).toBe(true);
      stop();
    });

    it("shows a thread as read or starred as soon as the user makes it so", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("da-leggere"), priority("t2")]);
      await useTriageStore.getState().loadPriority(null);
      const stop = followThreadActions();
      const before = useTriageStore.getState().priority;

      useThreadStore.getState().updateThread("da-leggere", { isRead: true });
      expect(useTriageStore.getState().priority.map((p) => p.thread.isRead)).toEqual([true, false]);
      useThreadStore.getState().updateThread("da-leggere", { isStarred: true });
      expect(useTriageStore.getState().priority[0]?.thread).toMatchObject({ isRead: true, isStarred: true });

      // Nothing else was read from the database for this, and the other row is untouched.
      expect(getPriorityThreads).toHaveBeenCalledTimes(1);
      expect(useTriageStore.getState().priority[1]).toBe(before[1]);
      stop();
    });

    it("stops following when the section goes away", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([priority("t1")]);
      await useTriageStore.getState().loadPriority(null);
      followThreadActions()();

      useThreadStore.getState().removeThread("t1");

      expect(useTriageStore.getState().priority).toHaveLength(1);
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
