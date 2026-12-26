import { describe, it, expect, beforeEach, vi } from "vitest";

const { navigateToThread, getThreadById, getThreadLabelIds, windows } = vi.hoisted(() => ({
  navigateToThread: vi.fn(),
  getThreadById: vi.fn(),
  getThreadLabelIds: vi.fn(),
  windows: { created: [] as { label: string; options: Record<string, unknown> }[], existing: null as null | { setFocus: () => Promise<void> } },
}));

vi.mock("@/router/navigate", () => ({ navigateToThread }));
vi.mock("@/services/db/threads", () => ({ getThreadById, getThreadLabelIds }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = vi.fn(async () => windows.existing);
    once = vi.fn();
    constructor(label: string, options: Record<string, unknown>) {
      windows.created.push({ label, options });
    }
  },
}));

import { useThreadStore, type Thread } from "@/stores/threadStore";
import { isThreadWindow, openMailThread } from "./openMailThread";

function thread(id: string, accountId = "acc-1"): Thread {
  return {
    id,
    accountId,
    subject: `Oggetto ${id}`,
    snippet: "",
    lastMessageAt: 1,
    messageCount: 1,
    isRead: true,
    isStarred: false,
    isPinned: false,
    isMuted: false,
    hasAttachments: false,
    labelIds: ["INBOX"],
    fromName: "Giulia",
    fromAddress: "giulia@example.com",
  };
}

const ROW = {
  id: "t-far",
  account_id: "acc-1",
  subject: "Fattura di ottobre",
  snippet: "In allegato",
  last_message_at: 1700000000000,
  message_count: 3,
  is_read: 0,
  is_starred: 1,
  is_pinned: 0,
  is_muted: 0,
  has_attachments: 1,
  from_name: "Giulia",
  from_address: "giulia@example.com",
};

beforeEach(() => {
  vi.clearAllMocks();
  windows.created = [];
  windows.existing = null;
  window.history.pushState({}, "", "/");
  useThreadStore.getState().setThreads([thread("t-near")]);
  getThreadById.mockResolvedValue(ROW);
  getThreadLabelIds.mockResolvedValue(["INBOX", "Label_1"]);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("in the main window", () => {
  it("opens a conversation of the list by going to it", async () => {
    expect(await openMailThread("acc-1", "t-near")).toBe(true);
    expect(navigateToThread).toHaveBeenCalledWith("t-near");
    expect(getThreadById).not.toHaveBeenCalled();
    expect(windows.created).toEqual([]);
  });

  it("loads a conversation that is not in the list, adds it and goes to it", async () => {
    expect(await openMailThread("acc-1", "t-far")).toBe(true);
    expect(getThreadById).toHaveBeenCalledWith("acc-1", "t-far");
    expect(useThreadStore.getState().threads.map((t) => t.id)).toEqual(["t-near", "t-far"]);
    expect(useThreadStore.getState().threadMap.get("t-far")).toEqual({
      id: "t-far",
      accountId: "acc-1",
      subject: "Fattura di ottobre",
      snippet: "In allegato",
      lastMessageAt: 1700000000000,
      messageCount: 3,
      isRead: false,
      isStarred: true,
      isPinned: false,
      isMuted: false,
      hasAttachments: true,
      labelIds: ["INBOX", "Label_1"],
      fromName: "Giulia",
      fromAddress: "giulia@example.com",
    });
    expect(navigateToThread).toHaveBeenCalledWith("t-far");
  });

  it("does not take another account's conversation with the same id for it", async () => {
    useThreadStore.getState().setThreads([thread("t-far", "acc-2")]);
    expect(await openMailThread("acc-1", "t-far")).toBe(true);
    expect(getThreadById).toHaveBeenCalledWith("acc-1", "t-far");
    expect(useThreadStore.getState().threadMap.get("t-far")?.accountId).toBe("acc-1");
  });

  it("says so when the conversation is no longer there, and goes nowhere", async () => {
    getThreadById.mockResolvedValue(undefined);
    expect(await openMailThread("acc-1", "t-gone")).toBe(false);
    expect(navigateToThread).not.toHaveBeenCalled();
    expect(useThreadStore.getState().threads.map((t) => t.id)).toEqual(["t-near"]);
  });

  it("says so when the database cannot be read", async () => {
    getThreadById.mockRejectedValue(new Error("db closed"));
    expect(await openMailThread("acc-1", "t-far")).toBe(false);
    expect(navigateToThread).not.toHaveBeenCalled();
  });
});

describe("in the window of one conversation", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/?thread=t-open&account=acc-1");
  });

  it("knows where it is", () => {
    expect(isThreadWindow()).toBe(true);
    window.history.pushState({}, "", "/");
    expect(isThreadWindow()).toBe(false);
  });

  it("opens the conversation in a window of its own, without touching the route", async () => {
    expect(await openMailThread("acc-1", "t-far/1")).toBe(true);
    expect(navigateToThread).not.toHaveBeenCalled();
    expect(windows.created).toHaveLength(1);
    expect(windows.created[0]?.label).toBe("thread-t-far_1");
    expect(windows.created[0]?.options).toMatchObject({
      url: "index.html?thread=t-far%2F1&account=acc-1",
      title: "Fattura di ottobre",
    });
    // The list of this window is left as it was.
    expect(useThreadStore.getState().threads.map((t) => t.id)).toEqual(["t-near"]);
  });

  it("brings forward the window when that conversation already has one", async () => {
    const setFocus = vi.fn(async () => {});
    windows.existing = { setFocus };
    expect(await openMailThread("acc-1", "t-far")).toBe(true);
    expect(setFocus).toHaveBeenCalled();
    expect(windows.created).toEqual([]);
  });

  it("opens nothing for a conversation that is no longer there", async () => {
    getThreadById.mockResolvedValue(undefined);
    expect(await openMailThread("acc-1", "t-gone")).toBe(false);
    expect(windows.created).toEqual([]);
  });
});
