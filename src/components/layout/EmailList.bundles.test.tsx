import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

/** The groups of the inbox ("Social"…) inside the real list, with the real rows and stores. */
const db = vi.hoisted(() => ({
  /** The page of the inbox the list loads. */
  rows: [] as Record<string, unknown>[],
  social: [] as Record<string, unknown>[],
  categories: new Map<string, string>(),
}));

vi.mock("@/hooks/useRouteNavigation", () => ({
  useActiveLabel: () => "inbox",
  useActiveCategory: () => "All",
  useSelectedThreadId: () => null,
}));
vi.mock("@/router/navigate", () => ({ navigateToThread: vi.fn(), navigateToLabel: vi.fn() }));
vi.mock("@/services/db/threads", () => ({
  getThreadsForAccount: vi.fn(async () => db.rows),
  getThreadsForCategory: vi.fn(async (_a: string, category: string, limit: number) =>
    category === "Social" ? db.social.slice(0, limit) : []),
  getThreadLabelIds: vi.fn(async () => ["INBOX"]),
  deleteThread: vi.fn(),
}));
vi.mock("@/services/db/threadCategories", () => ({
  getCategoriesForThreads: vi.fn(async () => db.categories),
  getCategoryUnreadCounts: vi.fn(async () => new Map()),
}));
vi.mock("@/services/db/followUpReminders", () => ({ getActiveFollowUpThreadIds: vi.fn(async () => new Set()) }));
vi.mock("@/services/db/bundleRules", () => ({
  getBundleRules: vi.fn(async () => [{ category: "Social", is_bundled: 1 }]),
  getHeldThreadIds: vi.fn(async () => new Set()),
  getBundleSummaries: vi.fn(async () =>
    new Map([["Social", { count: db.social.length, latestSubject: "Modifiche", latestSender: "Facebook" }]])),
}));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/emailActions", () => ({
  archiveThread: vi.fn(),
  trashThread: vi.fn(),
  permanentDeleteThread: vi.fn(),
  spamThread: vi.fn(),
}));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn(async () => []) }));
vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));
vi.mock("@/hooks/useListSummaries", () => ({ useListSummaries: () => new Map() }));
vi.mock("@dnd-kit/core", () => ({
  useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef: () => {}, isDragging: false }),
}));
vi.mock("../email/CategoryTabs", () => ({ CategoryTabs: () => null }));
vi.mock("../email/PrioritySection", () => ({ PrioritySection: () => null }));

import { EmailList } from "./EmailList";
import { navigateToThread } from "@/router/navigate";
import { getThreadsForCategory } from "@/services/db/threads";
import { useAccountStore } from "@/stores/accountStore";
import { clearPendingRemovals, useThreadStore } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";

const row = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  account_id: "acc1",
  subject: `Oggetto ${id}`,
  snippet: "",
  last_message_at: 1000,
  message_count: 1,
  is_read: 0,
  is_starred: 0,
  is_pinned: 0,
  is_muted: 0,
  has_attachments: 0,
  from_name: `Mittente ${id}`,
  from_address: `${id}@example.com`,
  ...overrides,
});
const mail = (id: string) => screen.queryByText(`Oggetto ${id}`);
const group = () => screen.findByRole("button", { name: /^Social/ });

beforeEach(() => {
  vi.clearAllMocks();
  clearPendingRemovals();
  db.rows = [row("recente")];
  db.social = [row("s1"), row("s2", { is_read: 1 }), row("s3")];
  db.categories = new Map();
  useThreadStore.setState({
    threads: [], threadMap: new Map(), selectedThreadId: null, selectedThreadIds: new Set(), isLoading: false,
    searchQuery: "", searchThreadIds: null, searchResults: null, extraThreads: [], bundleThreads: [],
  });
  useAccountStore.setState({
    accounts: [{ id: "acc1", email: "io@example.com", displayName: null, avatarUrl: null, isActive: true }],
    activeAccountId: "acc1",
    unifiedView: false,
  });
  useUIStore.setState({ inboxViewMode: "unified", readFilter: "all" });
});

describe("inbox groups", () => {
  it("shows its threads when pressed, also those older than the loaded list, and opens them", async () => {
    render(<EmailList />);
    fireEvent.click(await group());

    await waitFor(() => expect(mail("s1")).toBeInTheDocument());
    expect(mail("s2")).toBeInTheDocument();
    expect(mail("s3")).toBeInTheDocument();
    fireEvent.click(mail("s3")!);
    expect(navigateToThread).toHaveBeenCalledWith("s3");
    // The reading pane finds it, also after the list is read again.
    act(() => useThreadStore.getState().setThreads([]));
    expect(useThreadStore.getState().threadMap.get("s3")?.subject).toBe("Oggetto s3");

    fireEvent.click(await group());
    expect(mail("s1")).toBeNull();
  });

  it("loses a thread as soon as it is archived, and counts the others", async () => {
    render(<EmailList />);
    fireEvent.click(await group());
    await waitFor(() => expect(mail("s1")).toBeInTheDocument());

    act(() => useThreadStore.getState().removeThread("s1"));

    expect(mail("s1")).toBeNull();
    expect(await group()).toHaveTextContent("Social2");
  });

  it("follows the read filter, and says so when nothing is left", async () => {
    render(<EmailList />);
    fireEvent.click(await group());
    await waitFor(() => expect(mail("s1")).toBeInTheDocument());

    act(() => useUIStore.setState({ readFilter: "read" }));
    expect(mail("s1")).toBeNull();
    expect(mail("s2")).toBeInTheDocument();

    act(() => useThreadStore.getState().updateThread("s2", { isRead: false }));
    expect(screen.getByText("Nessuna email letta")).toBeInTheDocument();
  });

  it("offers the rest of a long group", async () => {
    db.social = Array.from({ length: 60 }, (_, i) => row(`l${i}`));
    render(<EmailList />);
    fireEvent.click(await group());
    await waitFor(() => expect(mail("l49")).toBeInTheDocument());
    expect(mail("l50")).toBeNull();
    expect(await group()).toHaveTextContent("Social60");

    fireEvent.click(screen.getByRole("button", { name: "Mostra altre" }));

    await waitFor(() => expect(mail("l59")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Mostra altre" })).toBeNull();
  });

  it("says when its threads cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getThreadsForCategory).mockRejectedValueOnce(new Error("database"));
    render(<EmailList />);
    fireEvent.click(await group());
    expect(await screen.findByText("Non è stato possibile caricare queste email")).toBeInTheDocument();
  });

  it("does not hide what a search finds", async () => {
    db.rows = [row("recente"), row("s1")];
    db.categories = new Map([["s1", "Social"]]);
    render(<EmailList />);
    await group();
    await waitFor(() => expect(mail("s1")).toBeNull());

    act(() => useThreadStore.getState().setSearchResults([useThreadStore.getState().threadMap.get("s1")!], false));

    expect(mail("s1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Social/ })).toBeNull();
  });
});
