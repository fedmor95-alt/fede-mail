import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const route = vi.hoisted(() => ({ selectedThreadId: null as string | null }));

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("@/services/ai/triage", () => ({
  triageKey: (accountId: string, threadId: string) => `${accountId}\u0000${threadId}`,
  onTriageResults: () => () => {},
  getTriageForThreads: vi.fn(async () => new Map()),
  getPriorityThreads: vi.fn(),
  dismissPriorityThread: vi.fn(),
}));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(), setSetting: vi.fn(async () => {}) }));
vi.mock("@/hooks/useRouteNavigation", () => ({ useSelectedThreadId: () => route.selectedThreadId }));
vi.mock("@/router/navigate", () => ({ navigateToSettings: vi.fn() }));

import { PrioritySection } from "./PrioritySection";
import { isAiFeatureUsable } from "@/services/ai/features";
import { dismissPriorityThread, getPriorityThreads, type PriorityThread } from "@/services/ai/triage";
import { getSetting, setSetting } from "@/services/db/settings";
import { navigateToSettings } from "@/router/navigate";
import { resetTriageStore, useTriageStore } from "@/stores/triageStore";
import { clearPendingRemovals, useThreadStore, type Thread } from "@/stores/threadStore";

const OPTIONS = { readFilter: "all", exclude: expect.any(Function) };

function item(id: string, overrides: Partial<Thread> = {}, triage: Partial<PriorityThread["triage"]> = {}): PriorityThread {
  return {
    fingerprint: "t1:1000",
    triage: { summary: `Riassunto ${id}`, priority: "high", reason: "reply_needed", ...triage },
    thread: {
      id,
      accountId: "acc1",
      subject: `Oggetto ${id}`,
      snippet: "Anteprima",
      lastMessageAt: Date.now() - 3_600_000,
      messageCount: 1,
      isRead: false,
      isStarred: false,
      isPinned: false,
      isMuted: false,
      hasAttachments: false,
      labelIds: ["INBOX"],
      fromName: `Mittente ${id}`,
      fromAddress: `${id}@example.com`,
      ...overrides,
    },
  };
}

const onOpen = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  resetTriageStore();
  clearPendingRemovals();
  route.selectedThreadId = null;
  useThreadStore.setState({ threads: [], threadMap: new Map(), extraThreads: [], searchResults: null });
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  vi.mocked(getPriorityThreads).mockResolvedValue([item("t1"), item("t2")]);
  vi.mocked(dismissPriorityThread).mockResolvedValue();
  vi.mocked(getSetting).mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PrioritySection", () => {
  it("lists the threads that wait for the user: sender, one-line summary, why", async () => {
    vi.mocked(getPriorityThreads).mockResolvedValue([
      item("t1", { fromName: "Anna Bianchi" }, { summary: "Chiede il preventivo della cucina" }),
      item("t2", { fromName: null, fromAddress: "banca@example.com" }, { summary: "Fattura da pagare", reason: "money" }),
    ]);
    render(<PrioritySection accountId={null} onOpen={onOpen} />);

    expect(await screen.findByText("Anna Bianchi")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Prioritarie" })).toBeInTheDocument();
    expect(screen.getByText("Chiede il preventivo della cucina")).toBeInTheDocument();
    expect(screen.getByText("Chiede una risposta")).toBeInTheDocument();
    expect(screen.getByText("banca@example.com")).toBeInTheDocument();
    expect(screen.getByText("Pagamento")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByTitle("Generato dall'AI: può contenere errori")).toBeInTheDocument();
    expect(isAiFeatureUsable).toHaveBeenCalledWith("priority_inbox");
    expect(getPriorityThreads).toHaveBeenCalledWith(null, 5, expect.any(Number), OPTIONS);
  });

  it("says when the mail arrived in Italian", async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    vi.mocked(getPriorityThreads).mockResolvedValue([item("t1", { lastMessageAt: yesterday.getTime() })]);
    render(<PrioritySection accountId={null} onOpen={onOpen} />);

    await screen.findByText("Mittente t1");
    expect(screen.getByText("Ieri")).toBeInTheDocument();
    expect(screen.queryByText("Yesterday")).toBeNull();
  });

  it("shows the day of a deadline", async () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const day = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
    vi.mocked(getPriorityThreads).mockResolvedValue([item("t1", {}, { reason: "deadline", deadline: day })]);
    render(<PrioritySection accountId={null} onOpen={onOpen} />);

    expect(await screen.findByText("Scadenza: domani")).toBeInTheDocument();
  });

  it("is not there when the feature is off", async () => {
    vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
    const { container } = render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await act(async () => {});

    expect(container).toBeEmptyDOMElement();
    expect(getPriorityThreads).not.toHaveBeenCalled();
  });

  it("is not there when nothing waits for the user", async () => {
    vi.mocked(getPriorityThreads).mockResolvedValue([]);
    const { container } = render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await waitFor(() => expect(getPriorityThreads).toHaveBeenCalled());
    await act(async () => {});

    expect(container).toBeEmptyDOMElement();
  });

  it("asks only for the account whose list is shown, and shows only its threads", async () => {
    // Left in the store by the unified view.
    useTriageStore.setState({ priority: [item("altro", { accountId: "acc2" })] });
    vi.mocked(getPriorityThreads).mockResolvedValue([item("t1")]);
    render(<PrioritySection accountId="acc1" onOpen={onOpen} />);

    expect(await screen.findByText("Mittente t1")).toBeInTheDocument();
    expect(screen.queryByText("Mittente altro")).toBeNull();
    expect(getPriorityThreads).toHaveBeenCalledWith("acc1", 5, expect.any(Number), OPTIONS);
  });

  it("opens the thread on click", async () => {
    render(<PrioritySection accountId={null} onOpen={onOpen} />);

    fireEvent.click(await screen.findByRole("button", { name: /Prioritaria: Mittente t2/ }));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]?.[0]).toMatchObject({ id: "t2", accountId: "acc1" });
  });

  it("marks the row of the thread that is open", async () => {
    route.selectedThreadId = "t2";
    render(<PrioritySection accountId={null} onOpen={onOpen} />);

    const open = (await screen.findByRole("button", { name: /Prioritaria: Mittente t2/ })).closest("li");
    const other = screen.getByRole("button", { name: /Prioritaria: Mittente t1/ }).closest("li");
    expect(open?.className).toContain("bg-bg-selected");
    expect(other?.className).not.toContain("bg-bg-selected");
  });

  it("stays out of the list's own rows: keyboard navigation and the scroll to the selected thread do not see it", async () => {
    const { container } = render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");

    expect(container.querySelector("[data-thread-id]")).toBeNull();
    // The threads can be opened by id, but the list's order is untouched.
    expect(useThreadStore.getState().threads).toEqual([]);
    expect(useThreadStore.getState().threadMap.has("t1")).toBe(true);
  });

  it("'Fatto' takes the thread out, remembers it until its next message, and lets the next one in", async () => {
    vi.mocked(getPriorityThreads).mockResolvedValueOnce([item("t1"), item("t2")]);
    render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");
    // What the database gives once "t1" is set aside: the next thread waiting moves up.
    vi.mocked(getPriorityThreads).mockResolvedValue([item("t2"), item("t3")]);

    fireEvent.click(screen.getAllByRole("button", { name: "Fatto" })[0]!);

    // Gone at once, before anything is read again.
    expect(screen.queryByText("Mittente t1")).toBeNull();
    expect(await screen.findByText("Mittente t3")).toBeInTheDocument();
    expect(screen.getByText("Mittente t2")).toBeInTheDocument();
    expect(screen.queryByText("Mittente t1")).toBeNull();
    expect(dismissPriorityThread).toHaveBeenCalledWith("acc1", "t1", "t1:1000");
    expect(getPriorityThreads).toHaveBeenCalledTimes(2);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("disappears when the last thread is done", async () => {
    vi.mocked(getPriorityThreads).mockResolvedValueOnce([item("t1")]);
    vi.mocked(getPriorityThreads).mockResolvedValue([]);
    const { container } = render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");

    fireEvent.click(screen.getByRole("button", { name: "Fatto" }));

    await waitFor(() => expect(container).toBeEmptyDOMElement());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  describe("what the user does to a thread elsewhere", () => {
    /** The database as it is while an archive waits for its undo window: nothing has changed yet. */
    function databaseStillHas(...items: PriorityThread[]) {
      vi.mocked(getPriorityThreads).mockImplementation(async (_account, _limit, _now, options) =>
        items.filter((i) => !options?.exclude?.(i.thread.accountId, i.thread.id)),
      );
    }

    it("takes an archived or deleted thread out at once, without waiting for the next sync", async () => {
      databaseStillHas(item("t1"), item("t2"), item("t3"));
      render(<PrioritySection accountId={null} onOpen={onOpen} />);
      await screen.findByText("Mittente t1");

      // What archive, delete, spam and move all do first.
      act(() => useThreadStore.getState().removeThread("t1"));

      expect(screen.queryByText("Mittente t1")).toBeNull();
      expect(screen.getByText("Mittente t2")).toBeInTheDocument();
      // No row is left that would open an empty reader.
      expect(useThreadStore.getState().threadMap.has("t1")).toBe(false);
    });

    it("does not bring it back when a sync ends before the archive reached the database", async () => {
      databaseStillHas(item("t1"), item("t2"));
      render(<PrioritySection accountId={null} onOpen={onOpen} />);
      await screen.findByText("Mittente t1");
      act(() => useThreadStore.getState().removeThread("t1"));
      await act(async () => {});
      vi.useFakeTimers();

      window.dispatchEvent(new Event("velo-sync-done"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });

      expect(screen.queryByText("Mittente t1")).toBeNull();
      expect(screen.getByText("Mittente t2")).toBeInTheDocument();

      // Ctrl+Z: the undo lets it come back and announces itself with the same event.
      clearPendingRemovals(["t1"]);
      window.dispatchEvent(new Event("velo-sync-done"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(screen.getByText("Mittente t1")).toBeInTheDocument();
    });

    // (Ids of their own: the thread store remembers for a while what was just read.)
    it("shows a thread as read as soon as it is opened", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([item("aperta"), item("chiusa")]);
      render(<PrioritySection accountId={null} onOpen={onOpen} />);
      const sender = await screen.findByText("Mittente aperta");
      expect(sender.className).toContain("font-semibold");

      act(() => useThreadStore.getState().updateThread("aperta", { isRead: true }));

      expect(screen.getByText("Mittente aperta").className).not.toContain("font-semibold");
      expect(screen.getByText("Mittente chiusa").className).toContain("font-semibold");
    });
  });

  describe("the list's read filter", () => {
    it("asks only for unread threads under «Non lette», and for read ones under «Lette»", async () => {
      const { rerender } = render(<PrioritySection accountId="acc1" readFilter="unread" onOpen={onOpen} />);
      await screen.findByText("Mittente t1");
      expect(getPriorityThreads).toHaveBeenLastCalledWith("acc1", 5, expect.any(Number), { ...OPTIONS, readFilter: "unread" });

      rerender(<PrioritySection accountId="acc1" readFilter="read" onOpen={onOpen} />);
      await waitFor(() =>
        expect(getPriorityThreads).toHaveBeenLastCalledWith("acc1", 5, expect.any(Number), { ...OPTIONS, readFilter: "read" }),
      );
    });

    it("never shows a thread the filter leaves out, also while the new list is being read", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValueOnce([item("letta", { isRead: true }), item("nuova")]);
      const { rerender } = render(<PrioritySection accountId={null} onOpen={onOpen} />);
      await screen.findByText("Mittente letta");
      vi.mocked(getPriorityThreads).mockImplementation(() => new Promise(() => {}));

      rerender(<PrioritySection accountId={null} readFilter="unread" onOpen={onOpen} />);

      expect(screen.queryByText("Mittente letta")).toBeNull();
      expect(screen.getByText("Mittente nuova")).toBeInTheDocument();
    });

    it("lets a thread go under «Non lette» once it has been read", async () => {
      vi.mocked(getPriorityThreads).mockResolvedValue([item("da-leggere"), item("resta")]);
      render(<PrioritySection accountId={null} readFilter="unread" onOpen={onOpen} />);
      await screen.findByText("Mittente da-leggere");

      act(() => useThreadStore.getState().updateThread("da-leggere", { isRead: true }));

      expect(screen.queryByText("Mittente da-leggere")).toBeNull();
      expect(screen.getByText("Mittente resta")).toBeInTheDocument();
    });
  });

  it("collapses to its header and remembers it", async () => {
    render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");
    const header = screen.getByRole("button", { name: /^Prioritarie/ });
    expect(header).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(header);

    expect(screen.queryByText("Mittente t1")).toBeNull();
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(setSetting).toHaveBeenCalledWith("ai_priority_collapsed", "true");

    fireEvent.click(header);
    expect(screen.getByText("Mittente t1")).toBeInTheDocument();
    expect(setSetting).toHaveBeenLastCalledWith("ai_priority_collapsed", "false");
  });

  it("comes back collapsed when it was left so", async () => {
    vi.mocked(getSetting).mockResolvedValue("true");
    render(<PrioritySection accountId={null} onOpen={onOpen} />);

    const header = await screen.findByRole("button", { name: /^Prioritarie/ });
    await waitFor(() => expect(header).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByText("Mittente t1")).toBeNull();
    expect(getSetting).toHaveBeenCalledWith("ai_priority_collapsed");
  });

  it("links to the AI settings, where its switch is", async () => {
    render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");

    fireEvent.click(screen.getByRole("button", { name: "Impostazioni di Prioritarie" }));

    expect(navigateToSettings).toHaveBeenCalledWith("ai");
  });

  it("reads again when the background job saves new results", async () => {
    render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");
    vi.mocked(getPriorityThreads).mockResolvedValue([item("t1"), item("t2"), item("t3")]);

    act(() =>
      useTriageStore.getState().applyResults([
        { accountId: "acc1", threadId: "t3", fingerprint: "t1:1000", threadState: "t1:1000", summary: "Nuovo", priority: "high", reason: "deadline" },
      ]),
    );

    expect(await screen.findByText("Mittente t3")).toBeInTheDocument();
    expect(getPriorityThreads).toHaveBeenCalledTimes(2);
  });

  // The event ends every mail sync and follows an undo, a sent message and a
  // snooze. Archiving, deleting and reading do not announce themselves: the
  // section learns of those from the thread store (see above).
  it("reads again, once, after a burst of sync events", async () => {
    render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");
    vi.useFakeTimers();
    vi.mocked(getPriorityThreads).mockResolvedValue([item("t2")]);

    window.dispatchEvent(new Event("velo-sync-done"));
    window.dispatchEvent(new Event("velo-sync-done"));
    window.dispatchEvent(new Event("velo-sync-done"));
    expect(getPriorityThreads).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });

    expect(getPriorityThreads).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Mittente t1")).toBeNull();
    expect(screen.getByText("Mittente t2")).toBeInTheDocument();
  });

  it("stops listening when it leaves the screen", async () => {
    const { unmount } = render(<PrioritySection accountId={null} onOpen={onOpen} />);
    await screen.findByText("Mittente t1");
    vi.useFakeTimers();

    unmount();
    window.dispatchEvent(new Event("velo-sync-done"));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(getPriorityThreads).toHaveBeenCalledTimes(1);
  });
});
