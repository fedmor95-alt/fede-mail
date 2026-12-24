import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DbMessage } from "@/services/db/messages";

/**
 * The assistant next to an open conversation: its button in the action bar,
 * its place in the right slot with the other panels, and a draft handed to
 * the reply editor. The action bar, the slot and the stores are real; the
 * panel itself is a stand-in (it has its own tests).
 */

const { thread, ai } = vi.hoisted(() => ({
  thread: { messages: [] as unknown[] },
  ai: { assistant: true },
}));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: (id: string) => id === "assistant_panel" && ai.assistant }));
vi.mock("@/components/assistant/AssistantPanel", () => ({
  AssistantPanel: (props: { accountId: string; threadId: string | null; messages?: DbMessage[]; onClose: () => void; onUseDraft?: (text: string) => void }) => (
    <div data-testid="assistant" data-account={props.accountId} data-thread={props.threadId ?? ""} data-messages={props.messages?.length ?? 0}>
      <button onClick={() => props.onUseDraft?.("Gentile Sarah,\n\nva bene <b>giovedì</b>.\n\nFederico")}>use draft</button>
      <button onClick={props.onClose}>close assistant</button>
    </div>
  ),
}));
vi.mock("./ContactSidebar", () => ({ ContactSidebar: () => <div data-testid="contact" /> }));
vi.mock("@/components/tasks/TaskSidebar", () => ({ TaskSidebar: () => <div data-testid="tasks" /> }));

vi.mock("@/services/messageBodies", () => ({ getMessagesWithBodies: vi.fn(async () => thread.messages) }));
vi.mock("@/services/emailActions", () => ({
  markThreadRead: vi.fn(async () => ({ success: true })),
  archiveThread: vi.fn(),
  trashThread: vi.fn(),
  permanentDeleteThread: vi.fn(),
  starThread: vi.fn(),
  spamThread: vi.fn(),
}));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async () => null),
  setSetting: vi.fn(async () => {}),
}));
vi.mock("@/services/db/threads", () => ({
  deleteThread: vi.fn(),
  pinThread: vi.fn(),
  unpinThread: vi.fn(),
  muteThread: vi.fn(),
  unmuteThread: vi.fn(),
}));
vi.mock("@/services/db/followUpReminders", () => ({
  insertFollowUpReminder: vi.fn(),
  getFollowUpForThread: vi.fn(async () => null),
  cancelFollowUpForThread: vi.fn(),
}));
vi.mock("@/services/gmail/draftDeletion", () => ({ deleteDraftsForThread: vi.fn() }));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/snooze/snoozeManager", () => ({ snoozeThread: vi.fn() }));
vi.mock("@/services/db/imageAllowlist", () => ({ getAllowlistedSenders: vi.fn(async () => new Set<string>()) }));
vi.mock("./SnoozeDialog", () => ({ SnoozeDialog: () => null }));
vi.mock("./FollowUpDialog", () => ({ FollowUpDialog: () => null }));
vi.mock("./ThreadSummary", () => ({ ThreadSummary: () => null }));
vi.mock("./SmartReplySuggestions", () => ({ SmartReplySuggestions: () => null }));
vi.mock("./InlineReply", () => ({ InlineReply: () => null }));
vi.mock("./RawMessageModal", () => ({ RawMessageModal: () => null }));
vi.mock("./MessageItem", () => ({ MessageItem: () => <div data-testid="message" /> }));
vi.mock("@/components/tasks/AiTaskExtractDialog", () => ({ AiTaskExtractDialog: () => null }));

import { setSetting } from "@/services/db/settings";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import type { Thread } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";
import { createMockDbMessage } from "@/test/mocks/entities.mock";
import { ThreadView } from "./ThreadView";

const message: DbMessage = createMockDbMessage({
  id: "m1",
  account_id: "a1",
  thread_id: "t1",
  subject: "Riunione",
  from_name: "Sarah",
  from_address: "sarah@example.com",
  reply_to: null,
  to_addresses: "federico@example.com",
  is_read: 1,
  body_html: "<p>Ci vediamo giovedì?</p>",
  body_text: "Ci vediamo giovedì?",
});

const openThread: Thread = {
  id: "t1",
  accountId: "a1",
  subject: "Riunione",
  snippet: "",
  lastMessageAt: 0,
  messageCount: 1,
  isRead: true,
  isStarred: false,
  isPinned: false,
  isMuted: false,
  hasAttachments: false,
  labelIds: [],
  fromName: "Sarah",
  fromAddress: "sarah@example.com",
};

async function showThread() {
  render(<ThreadView thread={openThread} />);
  await screen.findByTestId("message");
}

const assistantButton = (name = "Mostra assistente") => screen.queryByRole("button", { name });
const tabs = () => screen.queryAllByRole("tab").map((t) => `${t.textContent}${t.getAttribute("aria-selected") === "true" ? "*" : ""}`);

beforeEach(() => {
  vi.clearAllMocks();
  ai.assistant = true;
  thread.messages = [message];
  useAccountStore.setState({ activeAccountId: "a1" });
  useComposerStore.getState().closeComposer();
  useUIStore.setState({
    assistantPanelVisible: false,
    contactSidebarVisible: false,
    taskSidebarVisible: false,
    sidePanelFront: null,
    assistantFocusRequest: 0,
  });
});

describe("the assistant's button in the action bar", () => {
  it("opens the panel next to the conversation, with its messages, and remembers it", async () => {
    await showThread();
    expect(screen.queryByTestId("assistant")).toBeNull();
    const button = assistantButton()!;
    expect(button).toHaveAttribute("title", "Mostra assistente (Ctrl+Shift+Y)");
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(button).toHaveTextContent("✦");

    fireEvent.click(button);

    const panel = screen.getByTestId("assistant");
    expect(panel).toHaveAttribute("data-account", "a1");
    expect(panel).toHaveAttribute("data-thread", "t1");
    expect(panel).toHaveAttribute("data-messages", "1");
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "true");
    expect(assistantButton("Nascondi assistente")).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(assistantButton("Nascondi assistente")!);
    expect(screen.queryByTestId("assistant")).toBeNull();
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "false");
  });

  it("is not there, and neither is the panel, when the assistant cannot be used", async () => {
    ai.assistant = false;
    useUIStore.setState({ assistantPanelVisible: true });
    await showThread();
    expect(assistantButton()).toBeNull();
    expect(assistantButton("Nascondi assistente")).toBeNull();
    expect(screen.queryByTestId("assistant")).toBeNull();
  });

  it("shares the slot with the contact and the tasks: one in front, the others behind tabs", async () => {
    useUIStore.setState({ contactSidebarVisible: true, taskSidebarVisible: true });
    await showThread();
    expect(screen.getByTestId("contact")).toBeInTheDocument();
    expect(screen.queryByTestId("tasks")).toBeNull();
    expect(tabs()).toEqual(["Contatto*", "Attività"]);

    fireEvent.click(assistantButton()!);
    expect(tabs()).toEqual(["✦Assistente*", "Contatto", "Attività"]);
    expect(screen.getByTestId("assistant")).toBeInTheDocument();
    expect(screen.queryByTestId("contact")).toBeNull();
    expect(screen.queryByTestId("tasks")).toBeNull();

    // The tasks button brings its panel forward: nothing is closed.
    fireEvent.click(screen.getByRole("button", { name: "Nascondi pannello attività" }));
    expect(tabs()).toEqual(["✦Assistente", "Contatto", "Attività*"]);
    expect(screen.getByTestId("tasks")).toBeInTheDocument();
    expect(useUIStore.getState()).toMatchObject({ assistantPanelVisible: true, contactSidebarVisible: true, taskSidebarVisible: true });

    // And the assistant's button brings the assistant back.
    fireEvent.click(assistantButton("Nascondi assistente")!);
    expect(tabs()).toEqual(["✦Assistente*", "Contatto", "Attività"]);

    // In front, its button closes it and the next panel shows.
    fireEvent.click(assistantButton("Nascondi assistente")!);
    expect(tabs()).toEqual(["Contatto*", "Attività"]);
    expect(screen.getByTestId("contact")).toBeInTheDocument();
  });

  it("shows the panel again when the conversation is opened with the assistant left open", async () => {
    useUIStore.setState({ assistantPanelVisible: true });
    await showThread();
    expect(screen.getByTestId("assistant")).toBeInTheDocument();
    expect(tabs()).toEqual([]);
  });
});

describe("a draft from the assistant", () => {
  it("opens the reply to this conversation with the draft as editable text, and sends nothing", async () => {
    useUIStore.setState({ assistantPanelVisible: true });
    await showThread();
    expect(useComposerStore.getState().isOpen).toBe(false);

    fireEvent.click(screen.getByText("use draft"));

    const composer = useComposerStore.getState();
    expect(composer.isOpen).toBe(true);
    expect(composer).toMatchObject({
      mode: "reply",
      to: ["sarah@example.com"],
      subject: "Re: Riunione",
      threadId: "t1",
      threadAccountId: "a1",
      inReplyToMessageId: "m1",
    });
    // The draft comes first, as paragraphs; what looked like markup in it is text.
    expect(composer.bodyHtml.startsWith("<p>Gentile Sarah,</p><p>va bene &lt;b&gt;giovedì&lt;/b&gt;.</p><p>Federico</p>")).toBe(true);
    // Then the message being answered, quoted as in any reply.
    expect(composer.bodyHtml).toContain("ha scritto:");
    expect(composer.bodyHtml).toContain("Ci vediamo giovedì?");
    expect(composer.bodyHtml.indexOf("Federico</p>")).toBeLessThan(composer.bodyHtml.indexOf("ha scritto:"));
  });

  it("replies to the Reply-To address when the message has one", async () => {
    thread.messages = [{ ...message, reply_to: "team@example.com" }];
    useUIStore.setState({ assistantPanelVisible: true });
    await showThread();
    fireEvent.click(screen.getByText("use draft"));
    await waitFor(() => expect(useComposerStore.getState().to).toEqual(["team@example.com"]));
  });
});
