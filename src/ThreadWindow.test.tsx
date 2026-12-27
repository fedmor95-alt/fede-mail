import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("./components/email/ThreadView", () => ({
  ThreadView: ({ thread }: { thread: { subject: string | null } }) => <div data-testid="thread-view">{thread.subject}</div>,
}));
vi.mock("./components/composer/Composer", () => ({ Composer: () => null }));
vi.mock("./components/composer/UndoSendToast", () => ({ UndoSendToast: () => null }));
vi.mock("./components/ui/AiFallbackNotice", () => ({ AiFallbackNotice: () => null }));
vi.mock("./services/db/migrations", () => ({ runMigrations: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./services/ai/legacyMigration", () => ({ migrateLegacyAiSettings: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./services/db/accounts", () => ({ getAllAccounts: vi.fn().mockResolvedValue([]) }));
vi.mock("./services/db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./services/gmail/tokenManager", () => ({ initializeClients: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./services/db/threads", () => ({
  getThreadById: vi.fn().mockResolvedValue({
    id: "t1",
    account_id: "a1",
    subject: "Updated proposal",
    snippet: "",
    last_message_at: 0,
    message_count: 1,
    is_read: 1,
    is_starred: 0,
    is_pinned: 0,
    is_muted: 0,
    has_attachments: 0,
    from_name: "Bob",
    from_address: "bob@example.com",
  }),
  getThreadLabelIds: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/hooks/translationShared", () => ({ useTranslationUsable: () => true }));

import ThreadWindow from "./ThreadWindow";
import { getSetting } from "./services/db/settings";
import { useUIStore } from "./stores/uiStore";
import { TRANSLATE_MESSAGE_EVENT } from "./hooks/useMessageTranslation";
import { useContextMenuStore } from "./stores/contextMenuStore";

beforeEach(() => {
  // jsdom has no matchMedia; the window follows the system theme by default.
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  useContextMenuStore.getState().closeMenu();
  window.history.pushState({}, "", "/?thread=t1&account=a1");
});

describe("a thread in its own window", () => {
  it("opens with the assistant as it was left in the main window", async () => {
    useUIStore.setState({ assistantPanelVisible: false });
    vi.mocked(getSetting).mockImplementation(async (key: string) => (key === "assistant_panel_visible" ? "true" : null));
    const { unmount } = render(<ThreadWindow />);
    await screen.findByTestId("thread-view");
    expect(useUIStore.getState().assistantPanelVisible).toBe(true);
    unmount();

    useUIStore.setState({ assistantPanelVisible: false });
    vi.mocked(getSetting).mockResolvedValue(null);
    render(<ThreadWindow />);
    await screen.findByTestId("thread-view");
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
  });

  // At full height the conversation would push the AI notice below the window's edge.
  it("lets the conversation give way to the notice at the foot of the window", async () => {
    render(<ThreadWindow />);
    const conversation = await screen.findByTestId("thread-view");
    expect(conversation.parentElement).toHaveClass("flex-1", "min-h-0");
    expect(conversation.parentElement?.parentElement).toHaveClass("flex", "flex-col", "h-screen");
  });

  it("has the message menu, with «Traduci messaggio»", async () => {
    const heard: unknown[] = [];
    const listener = (event: Event) => heard.push((event as CustomEvent).detail);
    window.addEventListener(TRANSLATE_MESSAGE_EVENT, listener);
    render(<ThreadWindow />);
    expect(await screen.findByTestId("thread-view")).toHaveTextContent("Updated proposal");

    // What the «⋯» of a message does.
    act(() => {
      useContextMenuStore.getState().openMenu("message", { x: 10, y: 10 }, {
        messageId: "m1",
        threadId: "t1",
        accountId: "a1",
        fromAddress: "bob@example.com",
        fromName: "Bob",
        replyTo: null,
        toAddresses: "alice@example.com",
        ccAddresses: null,
        subject: "Updated proposal",
        date: 1_700_000_000_000,
        bodyHtml: "<p>Hello</p>",
        bodyText: "Hello",
      });
    });

    fireEvent.click(await screen.findByRole("menuitem", { name: "Traduci messaggio" }));

    window.removeEventListener(TRANSLATE_MESSAGE_EVENT, listener);
    expect(heard).toEqual([{ messageId: "m1", accountId: "a1" }]);
  });
});
