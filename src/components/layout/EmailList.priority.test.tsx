import { describe, it, expect, beforeEach, vi } from "vitest";
import { useEffect } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

/**
 * The real "Prioritarie" section inside the real list, with the real thread
 * rows, stores and keyboard shortcuts. Stand-ins: the route (kept in memory),
 * the database and the triage results.
 */
const route = vi.hoisted(() => {
  let selected: string | null = null;
  const listeners = new Set<() => void>();
  return {
    label: "inbox",
    category: "All",
    get: () => selected,
    set(id: string | null) {
      selected = id;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
const db = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  /** Every thread that waits for the user, most urgent first. */
  waiting: [] as unknown[],
  dismissed: new Set<string>(),
}));

vi.mock("@/hooks/useRouteNavigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useActiveLabel: () => route.label,
    useActiveCategory: () => route.category,
    useSelectedThreadId: () => useSyncExternalStore(route.subscribe, route.get),
  };
});
vi.mock("@/router/navigate", () => ({
  navigateToThread: (id: string) => route.set(id),
  navigateToLabel: vi.fn(),
  navigateBack: vi.fn(),
  navigateToSettings: vi.fn(),
  getActiveLabel: () => route.label,
  getSelectedThreadId: () => route.get(),
}));
vi.mock("@/services/db/threads", () => ({
  getThreadsForAccount: vi.fn(async () => db.rows),
  getThreadsForCategory: vi.fn(async () => db.rows),
  getThreadLabelIds: vi.fn(async () => ["INBOX"]),
  deleteThread: vi.fn(),
  pinThread: vi.fn(),
  unpinThread: vi.fn(),
  muteThread: vi.fn(),
  unmuteThread: vi.fn(),
}));
vi.mock("@/services/db/threadCategories", () => ({
  getCategoriesForThreads: vi.fn(async () => new Map()),
  getCategoryUnreadCounts: vi.fn(async () => new Map()),
}));
vi.mock("@/services/db/followUpReminders", () => ({ getActiveFollowUpThreadIds: vi.fn(async () => new Set()) }));
vi.mock("@/services/db/bundleRules", () => ({
  getBundleRules: vi.fn(async () => []),
  getHeldThreadIds: vi.fn(async () => new Set()),
  getBundleSummaries: vi.fn(async () => new Map()),
}));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/gmail/draftDeletion", () => ({ deleteDraftsForThread: vi.fn() }));
vi.mock("@/services/gmail/syncManager", () => ({ triggerSync: vi.fn() }));
vi.mock("@/services/emailActions", () => ({
  archiveThread: vi.fn(),
  trashThread: vi.fn(),
  permanentDeleteThread: vi.fn(),
  spamThread: vi.fn(),
  starThread: vi.fn(),
  markThreadRead: vi.fn(),
  undoLastAction: vi.fn(),
}));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn(async () => []) }));
vi.mock("@/services/messageBodies", () => ({ getMessagesWithBodies: vi.fn(async () => []) }));
vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => {}) }));
vi.mock("@/components/email/MessageItem", () => ({ parseUnsubscribeUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/utils/platform", () => ({ isMac: () => false }));
vi.mock("@/stores/shortcutStore", async () => {
  const { getDefaultKeyMap } = await import("@/constants/shortcuts");
  const keyMap = getDefaultKeyMap();
  return { useShortcutStore: { getState: () => ({ keyMap }) } };
});
vi.mock("@dnd-kit/core", () => ({
  useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef: () => {}, isDragging: false }),
}));
vi.mock("../email/CategoryTabs", () => ({ CategoryTabs: () => null }));
vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(async () => true),
  onAiFeaturesChanged: () => () => {},
}));
// Like the real one: what is set aside or about to leave the inbox is not listed.
vi.mock("@/services/ai/triage", () => ({
  triageKey: (accountId: string, threadId: string) => `${accountId}\u0000${threadId}`,
  onTriageResults: () => () => {},
  getTriageForThreads: vi.fn(async () => new Map()),
  dismissPriorityThread: vi.fn(async (_accountId: string, threadId: string) => {
    db.dismissed.add(threadId);
  }),
  getPriorityThreads: vi.fn(
    async (
      accountId: string | null,
      limit: number,
      _now: number,
      options: { readFilter?: string; exclude?: (accountId: string, threadId: string) => boolean } = {},
    ) =>
      (db.waiting as PriorityThread[])
        .filter((item) => accountId === null || item.thread.accountId === accountId)
        .filter((item) => !db.dismissed.has(item.thread.id))
        .filter((item) => !options.exclude?.(item.thread.accountId, item.thread.id))
        .filter((item) => options.readFilter === undefined || options.readFilter === "all" || (options.readFilter === "read") === item.thread.isRead)
        .slice(0, limit),
  ),
}));

import { EmailList } from "./EmailList";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useSelectedThreadId } from "@/hooks/useRouteNavigation";
import { getPriorityThreads, type PriorityThread } from "@/services/ai/triage";
import { useAccountStore } from "@/stores/accountStore";
import { clearPendingRemovals, useThreadStore, type Thread } from "@/stores/threadStore";
import { resetTriageStore } from "@/stores/triageStore";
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
    from_name: `Mittente ${id}`,
    from_address: `${id}@studio.it`,
    ...overrides,
  };
}

function waiting(id: string, overrides: Partial<Thread> = {}): PriorityThread {
  return {
    fingerprint: "t1:1000",
    triage: { summary: `Riassunto ${id}`, priority: "high", reason: "reply_needed" },
    thread: {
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
      fromName: `Mittente ${id}`,
      fromAddress: `${id}@studio.it`,
      ...overrides,
    },
  };
}

/** The list as the app mounts it: with the shortcuts and the selection mirrored from the route. */
function Mailbox() {
  useKeyboardShortcuts();
  const selected = useSelectedThreadId();
  useEffect(() => {
    if (useThreadStore.getState().selectedThreadId !== selected) useThreadStore.getState().selectThread(selected);
  }, [selected]);
  return <EmailList />;
}

const scrollIntoView = vi.fn();
/** The rows of the list it scrolled to, in order. */
const scrolledTo = () => scrollIntoView.mock.contexts.map((el) => (el as HTMLElement).dataset.threadId);

const section = () => screen.getByRole("region", { name: "Prioritarie" });
const inSection = (id: string) => within(section()).queryByRole("button", { name: `Prioritaria: Mittente ${id}: Riassunto ${id}` });
const listRow = (id: string) => screen.getByRole("button", { name: new RegExp(`email da Mittente ${id}:`) });
const listRows = () => screen.queryAllByRole("button", { name: /email da Mittente / });
const sectionIds = () =>
  within(section())
    .getAllByRole("button", { name: /^Prioritaria: / })
    .map((button) => /Mittente (\S+):/.exec(button.getAttribute("aria-label") ?? "")?.[1]);

async function press(key: string) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

async function mounted() {
  render(<Mailbox />);
  await waitFor(() => expect(useThreadStore.getState().isLoading).toBe(false));
  if (db.waiting.length > 0) await screen.findByRole("region", { name: "Prioritarie" });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTriageStore();
  clearPendingRemovals();
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
  route.label = "inbox";
  route.category = "All";
  route.set(null);
  db.rows = [row("t1"), row("t2"), row("t3")];
  db.waiting = [waiting("t2"), waiting("lontana")];
  db.dismissed = new Set();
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

describe("Prioritarie inside the list", () => {
  it("opens a thread without moving the list, and marks it in the section and in the list", async () => {
    await mounted();

    fireEvent.click(inSection("t2")!);

    await waitFor(() => expect(listRow("t2")).toHaveAttribute("aria-selected", "true"));
    expect(inSection("t2")!.closest("li")).toHaveClass("bg-bg-selected");
    expect(inSection("lontana")!.closest("li")).not.toHaveClass("bg-bg-selected");
    // The section is at the top: going to the thread's own row would scroll it away.
    expect(scrolledTo()).toEqual([]);
  });

  it("leaves j and k to the list: they walk its rows, from the open thread's own place", async () => {
    await mounted();
    fireEvent.click(inSection("t2")!);
    await waitFor(() => expect(route.get()).toBe("t2"));

    await press("j");
    expect(route.get()).toBe("t3");
    await press("k");
    await press("k");

    expect(route.get()).toBe("t1");
    expect(scrolledTo()).toEqual(["t3", "t2", "t1"]);
    // The rows of the section were never part of the walk.
    expect(useThreadStore.getState().threads.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("starts from the top of the list when the open thread is not on the page", async () => {
    await mounted();
    fireEvent.click(inSection("lontana")!);
    await waitFor(() => expect(route.get()).toBe("lontana"));
    // The reading pane finds the thread although the list does not hold it.
    expect(useThreadStore.getState().threadMap.get("lontana")?.subject).toBe("Oggetto lontana");

    await press("j");

    expect(route.get()).toBe("t1");
    expect(scrolledTo()).toEqual(["t1"]);
  });

  it("selects a range of the list with Shift also while a thread from the section is open", async () => {
    await mounted();
    fireEvent.click(inSection("lontana")!);
    await waitFor(() => expect(useThreadStore.getState().selectedThreadId).toBe("lontana"));

    fireEvent.click(listRow("t1"), { shiftKey: true });
    fireEvent.click(listRow("t3"), { shiftKey: true });

    expect([...useThreadStore.getState().selectedThreadIds].sort()).toEqual(["t1", "t2", "t3"]);
    expect(route.get()).toBe("lontana");
  });

  it("loses a thread the moment it is archived, and the next one waiting takes its place", async () => {
    db.waiting = ["t2", "a", "b", "c", "d", "sesta"].map((id) => waiting(id));
    await mounted();
    expect(sectionIds()).toEqual(["t2", "a", "b", "c", "d"]);

    // What archiving, deleting and marking as spam do to the list at once.
    act(() => useThreadStore.getState().removeThread("t2"));

    expect(inSection("t2")).toBeNull();
    await waitFor(() => expect(sectionIds()).toEqual(["a", "b", "c", "d", "sesta"]));

    // A sync that ends before the archive reached the database must not bring it back.
    await act(async () => {
      window.dispatchEvent(new Event("velo-sync-done"));
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    expect(sectionIds()).toEqual(["a", "b", "c", "d", "sesta"]);
  });

  it("fills the free place after «Fatto»", async () => {
    db.waiting = ["t2", "a", "b", "c", "d", "sesta"].map((id) => waiting(id));
    await mounted();

    fireEvent.click(within(inSection("a")!.closest("li")!).getByRole("button", { name: /Fatto/ }));

    await waitFor(() => expect(sectionIds()).toEqual(["t2", "b", "c", "d", "sesta"]));
  });

  it("is shown above an empty list, and its threads open from there", async () => {
    db.rows = [];
    db.waiting = [waiting("lontana")];
    await mounted();

    expect(listRows()).toEqual([]);
    fireEvent.click(inSection("lontana")!);

    await waitFor(() => expect(route.get()).toBe("lontana"));
    expect(useThreadStore.getState().threadMap.has("lontana")).toBe(true);
    expect(inSection("lontana")!.closest("li")).toHaveClass("bg-bg-selected");
  });

  it("follows the read filter of the list", async () => {
    db.rows = [row("t1"), row("t2", { is_read: 1 })];
    db.waiting = [waiting("t1"), waiting("t2", { isRead: true })];
    await mounted();
    expect(sectionIds()).toEqual(["t1", "t2"]);

    act(() => useUIStore.setState({ readFilter: "unread" }));
    await waitFor(() => expect(sectionIds()).toEqual(["t1"]));
    expect(vi.mocked(getPriorityThreads).mock.lastCall?.[3]).toMatchObject({ readFilter: "unread" });

    act(() => useUIStore.setState({ readFilter: "read" }));
    await waitFor(() => expect(sectionIds()).toEqual(["t2"]));
  });

  it("is in the Primary tab of the split inbox, with the same behaviour", async () => {
    useUIStore.setState({ inboxViewMode: "split" });
    route.category = "Primary";
    await mounted();

    fireEvent.click(inSection("t2")!);

    await waitFor(() => expect(listRow("t2")).toHaveAttribute("aria-selected", "true"));
    expect(scrolledTo()).toEqual([]);
  });
});
