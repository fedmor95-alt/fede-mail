import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * The inline reply listens for keys on the whole window: Ctrl+Enter sends
 * the mail being written, Escape empties it. Neither may happen for a key
 * pressed in the assistant's input. Both components here are the real ones.
 */

const { askAssistant, sendEmail } = vi.hoisted(() => ({
  askAssistant: vi.fn(async () => {}),
  sendEmail: vi.fn(async () => ({ success: true })),
}));

vi.mock("@/services/emailActions", () => ({ sendEmail, archiveThread: vi.fn() }));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => (key === "undo_send_delay_seconds" ? "0" : null)),
  setSetting: vi.fn(async () => {}),
}));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature: vi.fn(async () => null) }));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount: vi.fn(async () => []) }));
vi.mock("@/services/ai/writingStyleService", () => ({
  isAutoDraftEnabled: vi.fn(async () => false),
  generateAutoDraft: vi.fn(),
  regenerateAutoDraft: vi.fn(),
}));
vi.mock("@/services/ai/assistantSession", () => ({ askAssistant, regenerateAssistant: vi.fn(), stopAssistant: vi.fn() }));
vi.mock("./openMailThread", () => ({ openMailThread: vi.fn(), closeMailThread: vi.fn(), isThreadWindow: () => false }));

import { InlineReply } from "@/components/email/InlineReply";
import { useAccountStore } from "@/stores/accountStore";
import { resetAssistantStore } from "@/stores/assistantStore";
import type { Thread } from "@/stores/threadStore";
import { createMockDbMessage } from "@/test/mocks";
import { AssistantPanel } from "./AssistantPanel";

const message = createMockDbMessage({
  id: "m1",
  thread_id: "t-1",
  account_id: "acc-1",
  from_address: "sarah@example.com",
  subject: "Riunione",
});
const thread: Thread = {
  id: "t-1",
  accountId: "acc-1",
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

interface ReplyEditor {
  commands: { setContent: (html: string) => void };
  getText: () => string;
}

const WRITTEN = "La risposta che sto scrivendo a mano.";
const replyEditor = () => document.querySelector(".ProseMirror");
const input = () => screen.getByRole("textbox", { name: "Domanda per l'assistente" }) as HTMLTextAreaElement;

/** A conversation with the assistant open and a reply being written in the inline editor. */
async function writingAReplyNextToTheAssistant(): Promise<ReplyEditor> {
  render(
    <div>
      <InlineReply thread={thread} messages={[message]} accountId="acc-1" onSent={() => {}} />
      <AssistantPanel accountId="acc-1" threadId="t-1" messages={[message]} onClose={() => {}} />
    </div>,
  );
  act(() => {
    window.dispatchEvent(new CustomEvent("velo-inline-reply", { detail: { mode: "reply" } }));
  });
  await waitFor(() => expect(replyEditor()).not.toBeNull());
  const editor = (replyEditor() as unknown as { editor: ReplyEditor }).editor;
  act(() => editor.commands.setContent(`<p>${WRITTEN}</p>`));
  expect(editor.getText()).toContain(WRITTEN);
  return editor;
}

// jsdom has no layout: the editor asks where its caret is when it takes the focus.
Element.prototype.scrollIntoView = vi.fn();
const NO_RECT = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => NO_RECT;

beforeEach(() => {
  vi.clearAllMocks();
  resetAssistantStore();
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
});

describe("keys pressed in the assistant's input while a reply is being written", () => {
  it("Escape leaves the reply as it is", async () => {
    const editor = await writingAReplyNextToTheAssistant();
    input().focus();
    fireEvent.change(input(), { target: { value: "quando è la scadenza?" } });
    fireEvent.keyDown(input(), { key: "Escape" });

    expect(editor.getText()).toContain(WRITTEN);
    expect(replyEditor()).not.toBeNull();
    // The question is still there too; only the focus left the input.
    expect(input().value).toBe("quando è la scadenza?");

    // The same key outside the assistant still closes the reply: the check above is not empty.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(replyEditor()).toBeNull());
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("Enter with %o asks the question and sends no mail", async (modifier) => {
    const editor = await writingAReplyNextToTheAssistant();
    input().focus();
    fireEvent.change(input(), { target: { value: "quando è la scadenza?" } });
    fireEvent.keyDown(input(), { key: "Enter", ...modifier });

    await waitFor(() => expect(askAssistant).toHaveBeenCalledTimes(1));
    // Give a send the time it would take to start.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(editor.getText()).toContain(WRITTEN);

    // The same keys outside the assistant still send the reply: the check above is not empty.
    fireEvent.keyDown(document.body, { key: "Enter", ...modifier });
    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
  });
});
