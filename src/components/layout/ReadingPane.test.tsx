import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const { route, ai } = vi.hoisted(() => ({
  route: { threadId: null as string | null },
  ai: { assistant: true },
}));

vi.mock("@/hooks/useRouteNavigation", () => ({ useSelectedThreadId: () => route.threadId }));
vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: (id: string) => id === "assistant_panel" && ai.assistant }));
vi.mock("../email/ThreadView", () => ({
  ThreadView: ({ thread, assistantUsable }: { thread: { id: string }; assistantUsable?: boolean }) => (
    <div data-testid="thread-view" data-thread={thread.id} data-assistant-usable={String(assistantUsable)} />
  ),
}));
vi.mock("../assistant/AssistantPanel", () => ({
  AssistantPanel: (props: { accountId: string; threadId: string | null; onClose: () => void; onUseDraft?: unknown }) => (
    <div
      data-testid="assistant"
      data-account={props.accountId}
      data-thread={props.threadId === null ? "none" : props.threadId}
      data-draft={props.onUseDraft ? "yes" : "no"}
    >
      <button onClick={props.onClose}>close assistant</button>
    </div>
  ),
}));
vi.mock("@/services/db/settings", () => ({ setSetting: vi.fn(async () => {}) }));

import { setSetting } from "@/services/db/settings";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";
import { ReadingPane } from "./ReadingPane";

const THREAD: Thread = {
  id: "t-1",
  accountId: "acc-1",
  subject: "Preventivo",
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

beforeEach(() => {
  vi.clearAllMocks();
  route.threadId = null;
  ai.assistant = true;
  useThreadStore.getState().setThreads([THREAD]);
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
  useUIStore.setState({ assistantPanelVisible: false, sidePanelFront: null, sidePanelsShown: [] });
});

describe("with no conversation open", () => {
  it("shows only the empty state while the assistant is closed", () => {
    render(<ReadingPane />);
    expect(screen.getByText("Seleziona un'email da leggere")).toBeInTheDocument();
    expect(screen.queryByTestId("assistant")).toBeNull();
  });

  it("shows the assistant as a chat about the active account's mailbox", () => {
    useUIStore.setState({ assistantPanelVisible: true });
    render(<ReadingPane />);
    expect(screen.getByText("Seleziona un'email da leggere")).toBeInTheDocument();
    const assistant = screen.getByTestId("assistant");
    expect(assistant).toHaveAttribute("data-account", "acc-1");
    expect(assistant).toHaveAttribute("data-thread", "none");
    // There is nothing to reply to.
    expect(assistant).toHaveAttribute("data-draft", "no");
  });

  it("gives it the same place and width it has next to a conversation", () => {
    useUIStore.setState({ assistantPanelVisible: true });
    render(<ReadingPane />);
    const slot = screen.getByTestId("assistant").parentElement!;
    expect(slot.className.split(" ").filter((c) => /(^|:)w-/.test(c))).toEqual(["w-72", "@[860px]:w-80", "@[1040px]:w-96"]);
    expect(slot.className).toContain("shrink-0");
  });

  it("tells the store the assistant is the only panel on screen, whatever else is switched on", () => {
    useUIStore.setState({ assistantPanelVisible: true, taskSidebarVisible: true, sidePanelFront: "tasks" });
    const { unmount } = render(<ReadingPane />);
    expect(useUIStore.getState().sidePanelsShown).toEqual(["assistant"]);

    // So the shortcut closes it at the first press.
    act(() => useUIStore.getState().toggleAssistantPanel());
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(screen.queryByTestId("assistant")).toBeNull();
    expect(useUIStore.getState().sidePanelsShown).toEqual([]);
    unmount();
    useUIStore.setState({ taskSidebarVisible: false });
  });

  it("closes it from its own button, and remembers it", () => {
    useUIStore.setState({ assistantPanelVisible: true });
    render(<ReadingPane />);
    fireEvent.click(screen.getByText("close assistant"));
    expect(screen.queryByTestId("assistant")).toBeNull();
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "false");
  });

  it("does not show it when the assistant is switched off, or without an account", () => {
    useUIStore.setState({ assistantPanelVisible: true });
    ai.assistant = false;
    const { unmount } = render(<ReadingPane />);
    expect(screen.queryByTestId("assistant")).toBeNull();
    unmount();

    ai.assistant = true;
    useAccountStore.setState({ activeAccountId: null });
    render(<ReadingPane />);
    expect(screen.queryByTestId("assistant")).toBeNull();
    expect(screen.getByText("Seleziona un'email da leggere")).toBeInTheDocument();
  });
});

describe("with a conversation open", () => {
  it("leaves the assistant to the conversation's own slot", () => {
    route.threadId = "t-1";
    useUIStore.setState({ assistantPanelVisible: true });
    render(<ReadingPane />);
    expect(screen.getByTestId("thread-view")).toHaveAttribute("data-thread", "t-1");
    expect(screen.queryByTestId("assistant")).toBeNull();
    expect(screen.queryByText("Seleziona un'email da leggere")).toBeNull();
    // The panels on screen are for the conversation's slot to report.
    expect(useUIStore.getState().sidePanelsShown).toEqual([]);
  });

  // The conversation's view is rebuilt at every change of conversation: it is
  // told at once what this pane (which stays) already knows.
  it("tells each conversation it opens whether the assistant can be used", () => {
    useThreadStore.getState().setThreads([THREAD, { ...THREAD, id: "t-2" }]);
    route.threadId = "t-1";
    const { rerender } = render(<ReadingPane />);
    expect(screen.getByTestId("thread-view")).toHaveAttribute("data-assistant-usable", "true");

    route.threadId = "t-2";
    rerender(<ReadingPane />);
    expect(screen.getByTestId("thread-view")).toHaveAttribute("data-thread", "t-2");
    expect(screen.getByTestId("thread-view")).toHaveAttribute("data-assistant-usable", "true");

    ai.assistant = false;
    rerender(<ReadingPane />);
    expect(screen.getByTestId("thread-view")).toHaveAttribute("data-assistant-usable", "false");
  });
});
