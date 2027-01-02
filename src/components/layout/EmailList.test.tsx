import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const view = vi.hoisted(() => ({
  label: "inbox",
  category: "All",
  selected: null as string | null,
  /** The thread the stand-in for the section opens when clicked. */
  priorityOpens: "fuori-pagina",
  rows: [] as Record<string, unknown>[],
  summaries: new Map<string, string>(),
  summarized: [] as string[][],
}));

vi.mock("@/hooks/useRouteNavigation", () => ({
  useActiveLabel: () => view.label,
  useSelectedThreadId: () => view.selected,
  useInboxCategory: () => view.category,
}));
vi.mock("@/router/navigate", () => ({ navigateToThread: vi.fn(), navigateToLabel: vi.fn() }));
vi.mock("@/services/db/threads", () => ({
  getThreadsForAccount: vi.fn(async () => view.rows),
  getThreadsForCategory: vi.fn(async () => view.rows),
  getThreadLabelIds: vi.fn(async () => ["INBOX"]),
  deleteThread: vi.fn(),
}));
vi.mock("@/services/db/threadCategories", () => ({
  getCategoriesForThreads: vi.fn(async () => new Map()),
  getCategoryUnreadCounts: vi.fn(async () => new Map()),
}));
vi.mock("@/services/db/followUpReminders", () => ({ getActiveFollowUpThreadIds: vi.fn(async () => new Set()) }));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/emailActions", () => ({
  archiveThread: vi.fn(),
  trashThread: vi.fn(),
  permanentDeleteThread: vi.fn(),
  spamThread: vi.fn(),
}));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn(async () => []) }));
vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => {}) }));
vi.mock("@/hooks/useListSummaries", () => ({
  useListSummaries: (threads: { id: string }[]) => {
    view.summarized.push(threads.map((t) => t.id));
    return view.summaries;
  },
}));
vi.mock("../email/ThreadCard", () => ({
  ThreadCard: ({ thread, aiSummary }: { thread: { id: string; subject: string }; aiSummary?: string }) => (
    <div data-testid={`card-${thread.id}`} data-summary={aiSummary ?? ""}>
      {thread.subject}
    </div>
  ),
}));
vi.mock("../email/CategoryTabs", () => ({
  CategoryTabs: ({ activeCategory, onCategoryChange }: { activeCategory: string; onCategoryChange: (c: string) => void }) => (
    <div data-testid="tabs" data-active={activeCategory}>
      <button onClick={() => onCategoryChange("All")}>tab-All</button>
      <button onClick={() => onCategoryChange("Social")}>tab-Social</button>
    </div>
  ),
}));
vi.mock("../email/PrioritySection", () => ({
  PrioritySection: ({ accountId, readFilter, onOpen }: { accountId: string | null; readFilter?: string; onOpen: (t: unknown) => void }) => (
    <button
      data-testid="priority"
      data-account={String(accountId)}
      data-filter={String(readFilter)}
      onClick={() => onOpen({ id: view.priorityOpens, accountId: "acc1" })}
    >
      Prioritarie
    </button>
  ),
}));

import { EmailList } from "./EmailList";
import { navigateToThread, navigateToLabel } from "@/router/navigate";
import { getThreadsForCategory, getThreadsForAccount } from "@/services/db/threads";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore, clearPendingRemovals, type Thread } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    account_id: "acc1",
    subject: `Oggetto ${id}`,
    snippet: `Anteprima ${id}`,
    last_message_at: 1000,
    message_count: 1,
    is_read: 0,
    is_starred: 0,
    is_important: 0,
    has_attachments: 0,
    is_snoozed: 0,
    snooze_until: null,
    is_pinned: 0,
    is_muted: 0,
    from_name: "Anna",
    from_address: "anna@studio.it",
    ...overrides,
  };
}

/** A thread as the store holds it. */
function storedThread(id: string): Thread {
  return {
    id,
    accountId: "acc1",
    subject: `Oggetto ${id}`,
    snippet: `Anteprima ${id}`,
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
}

beforeEach(() => {
  vi.clearAllMocks();
  clearPendingRemovals();
  view.label = "inbox";
  view.category = "All";
  view.selected = null;
  view.priorityOpens = "fuori-pagina";
  view.rows = [row("t1"), row("t2")];
  view.summaries = new Map();
  view.summarized = [];
  useThreadStore.setState({
    threads: [],
    threadMap: new Map(),
    selectedThreadId: null,
    selectedThreadIds: new Set(),
    isLoading: false,
    searchQuery: "",
    searchThreadIds: null,
    searchResults: null,
    extraThreads: [],
  });
  useAccountStore.setState({
    accounts: [{ id: "acc1", email: "io@example.com", displayName: null, avatarUrl: null, isActive: true }],
    activeAccountId: "acc1",
    unifiedView: false,
  });
  useUIStore.setState({ inboxViewMode: "unified", readFilter: "all" });
});

describe("EmailList and the AI additions", () => {
  describe("the Prioritarie section", () => {
    it("is above the inbox list, for the account shown", async () => {
      render(<EmailList />);

      const card = await screen.findByTestId("card-t1");
      const section = screen.getByTestId("priority");
      expect(section).toHaveAttribute("data-account", "acc1");
      expect(section.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("covers every mail account in the unified view", async () => {
      useAccountStore.setState({ unifiedView: true });
      render(<EmailList />);

      await screen.findByTestId("card-t1");
      expect(screen.getByTestId("priority")).toHaveAttribute("data-account", "null");
    });

    it("is not in other folders", async () => {
      view.label = "sent";
      render(<EmailList />);

      await screen.findByTestId("card-t1");
      expect(screen.queryByTestId("priority")).toBeNull();
    });

    it("is not among search results", async () => {
      render(<EmailList />);
      await screen.findByTestId("priority");

      useThreadStore.getState().setSearch("preventivo", new Set(["t1"]));
      await waitFor(() => expect(screen.queryByTestId("priority")).toBeNull());

      useThreadStore.getState().clearSearch();
      expect(await screen.findByTestId("priority")).toBeInTheDocument();
    });

    it("opens its threads like the list does, without adding rows to the list", async () => {
      render(<EmailList />);

      fireEvent.click(await screen.findByTestId("priority"));

      expect(navigateToThread).toHaveBeenCalledWith("fuori-pagina");
      expect(useThreadStore.getState().threads.map((t) => t.id)).toEqual(["t1", "t2"]);
    });

    describe("and the scroll to the selected thread", () => {
      const scrollIntoView = vi.fn();
      beforeEach(() => {
        scrollIntoView.mockClear();
        Element.prototype.scrollIntoView = scrollIntoView;
      });
      /** The row the list scrolled to, each time it did. */
      const scrolledTo = () => scrollIntoView.mock.contexts.map((el) => (el as HTMLElement).dataset.threadId);
      /** The route now shows this thread. */
      function select(id: string, rerender: (ui: React.ReactElement) => void) {
        view.selected = id;
        rerender(<EmailList />);
      }

      it("does not pull the list down to the row of a thread opened from the section", async () => {
        view.priorityOpens = "t2";
        const { rerender } = render(<EmailList />);

        fireEvent.click(await screen.findByTestId("priority"));
        expect(navigateToThread).toHaveBeenCalledWith("t2");
        select("t2", rerender);

        // The section is at the top: scrolling to the thread's own row would take it away.
        expect(scrolledTo()).toEqual([]);
      });

      it("still follows the keyboard afterwards, also back to that same thread", async () => {
        view.priorityOpens = "t2";
        const { rerender } = render(<EmailList />);
        fireEvent.click(await screen.findByTestId("priority"));
        select("t2", rerender);

        select("t1", rerender);
        select("t2", rerender);

        expect(scrolledTo()).toEqual(["t1", "t2"]);
      });

      it("is not confused by a click on the row of the thread that is already open", async () => {
        view.priorityOpens = "t2";
        const { rerender } = render(<EmailList />);
        await screen.findByTestId("card-t2");
        select("t2", rerender);
        scrollIntoView.mockClear();

        // Nothing changes on screen: the next move with the keyboard must scroll as usual.
        fireEvent.click(screen.getByTestId("priority"));
        select("t1", rerender);
        select("t2", rerender);

        expect(scrolledTo()).toEqual(["t1", "t2"]);
      });
    });

    it("follows the list's read filter", async () => {
      render(<EmailList />);
      expect(await screen.findByTestId("priority")).toHaveAttribute("data-filter", "all");

      act(() => useUIStore.setState({ readFilter: "unread" }));

      expect(screen.getByTestId("priority")).toHaveAttribute("data-filter", "unread");
    });

    it("is there also when the list below it has nothing to show", async () => {
      view.rows = [];
      render(<EmailList />);

      // The threads that wait may be further back than the list, or in another tab.
      expect(await screen.findByTestId("priority")).toBeInTheDocument();
      await waitFor(() => expect(useThreadStore.getState().isLoading).toBe(false));
      expect(screen.getByTestId("priority")).toBeInTheDocument();
      expect(screen.queryByTestId("card-t1")).toBeNull();
    });

    it("stays the same section when the list goes from empty to full (it does not start over)", async () => {
      view.rows = [];
      render(<EmailList />);
      const before = await screen.findByTestId("priority");
      await waitFor(() => expect(useThreadStore.getState().isLoading).toBe(false));

      act(() => useThreadStore.getState().setThreads([{ ...storedThread("t1") }]));

      await screen.findByTestId("card-t1");
      expect(screen.getByTestId("priority")).toBe(before);
    });

    it("is in the Primary tab of the split inbox and not in the other tabs", async () => {
      useUIStore.setState({ inboxViewMode: "split" });
      view.category = "Primary";
      const { rerender } = render(<EmailList />);
      expect(await screen.findByTestId("priority")).toBeInTheDocument();

      view.category = "Updates";
      rerender(<EmailList />);

      expect(screen.queryByTestId("priority")).toBeNull();
    });
  });

  describe("the category filters", () => {
    it("are above the inbox without switching anything on, and start from the whole inbox", async () => {
      render(<EmailList />);

      expect(await screen.findByTestId("tabs")).toHaveAttribute("data-active", "All");
      await screen.findByTestId("card-t2");
      expect(getThreadsForAccount).toHaveBeenCalled();
      expect(getThreadsForCategory).not.toHaveBeenCalled();
    });

    it("are not in other folders", async () => {
      view.label = "sent";
      render(<EmailList />);

      await screen.findByTestId("card-t2");
      expect(screen.queryByTestId("tabs")).toBeNull();
    });

    it("open the chosen category, and the whole inbox again", async () => {
      render(<EmailList />);

      fireEvent.click(await screen.findByText("tab-Social"));
      expect(navigateToLabel).toHaveBeenLastCalledWith("inbox", { category: "Social" });

      fireEvent.click(screen.getByText("tab-All"));
      expect(navigateToLabel).toHaveBeenLastCalledWith("inbox", undefined);
    });

    it("list only the threads of the category that is open", async () => {
      view.category = "Social";
      render(<EmailList />);

      await screen.findByTestId("card-t2");
      expect(getThreadsForCategory).toHaveBeenCalledWith("acc1", "Social", 50, 0);
      expect(screen.getByText("Posta in arrivo — Social")).toBeInTheDocument();
    });
  });

  describe("one-line summaries", () => {
    it("asks for the whole page at once and hands each card its own", async () => {
      view.summaries = new Map([["t2", "Anna chiede il preventivo"]]);
      render(<EmailList />);

      expect(await screen.findByTestId("card-t2")).toHaveAttribute("data-summary", "Anna chiede il preventivo");
      expect(screen.getByTestId("card-t1")).toHaveAttribute("data-summary", "");
      expect(view.summarized[view.summarized.length - 1]).toEqual(["t1", "t2"]);
    });
  });

  describe("the divider under the pinned threads", () => {
    it("is in Italian and comes once, under the last pinned thread", async () => {
      view.rows = [row("fissata", { is_pinned: 1 }), row("fissata2", { is_pinned: 1 }), row("t1"), row("t2")];
      render(<EmailList />);

      await screen.findByTestId("card-t2");

      const dividers = screen.getAllByText("Altre email");
      expect(dividers).toHaveLength(1);
      expect(dividers[0]!.parentElement).toContainElement(screen.getByTestId("card-t1"));
      expect(screen.queryByText("Other emails")).toBeNull();
    });

    it("is not shown when nothing is pinned", async () => {
      render(<EmailList />);

      await screen.findByTestId("card-t2");
      expect(screen.queryByText("Altre email")).toBeNull();
    });
  });
});
