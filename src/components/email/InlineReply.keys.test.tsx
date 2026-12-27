import type { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reply box under a conversation listens for Ctrl+Enter (send) and
 * Escape (empty and close) on the whole window. These are the keys it must
 * leave alone: the ones pressed in another field, and all of them while the
 * composer is open over the conversation, as it is after "Usa come risposta".
 */

const { sendEmail } = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({ success: true })) }));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => false }));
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

import { COMPOSER_BUSY, replyWithDraft } from "@/components/assistant/replyHandoff";
import { findOwnText, QUOTED_MESSAGE_NODE } from "@/components/composer/ai/scope";
import { replyQuote } from "@/components/composer/ai/testEditor";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import type { Thread } from "@/stores/threadStore";
import { createMockDbMessage } from "@/test/mocks";
import { InlineReply } from "./InlineReply";

const WRITTEN = "La risposta che sto scrivendo a mano.";
const DRAFT = "Gentile Sarah,\n\nva bene giovedì alle 10.";

const message = createMockDbMessage({
  id: "m1",
  thread_id: "t-1",
  account_id: "acc-1",
  from_address: "sarah@example.com",
  reply_to: null,
  subject: "Riunione",
});
const thread = { id: "t-1", accountId: "acc-1", subject: "Riunione" } as Thread;

function replyEditor(): Editor | null {
  const element = document.querySelector(".ProseMirror") as (HTMLElement & { editor?: Editor }) | null;
  return element?.editor ?? null;
}

/** A reply being written under the conversation, and a field of the app that is not part of it. */
async function writingAReply(): Promise<{ editor: Editor; elsewhere: HTMLInputElement }> {
  render(
    <div>
      <input aria-label="Cerca nella posta" />
      <InlineReply thread={thread} messages={[message]} accountId="acc-1" onSent={() => {}} />
    </div>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Rispondi" }));
  await waitFor(() => expect(replyEditor()).not.toBeNull());
  const editor = replyEditor() as Editor;
  act(() => {
    editor.commands.setContent(`<p>${WRITTEN}</p>`);
  });
  return { editor, elsewhere: screen.getByLabelText("Cerca nella posta") as HTMLInputElement };
}

/** Long enough for a send to have started, had the key been taken for one. */
async function aMoment() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

beforeEach(() => {
  vi.clearAllMocks();
  useComposerStore.getState().closeComposer();
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
});

describe("InlineReply: keys pressed in another field of the window", () => {
  it.each([{ ctrlKey: true }, { metaKey: true }])("does not send the reply on Enter with %o", async (modifier) => {
    const { editor, elsewhere } = await writingAReply();
    elsewhere.focus();

    fireEvent.keyDown(elsewhere, { key: "Enter", ...modifier });
    await aMoment();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(editor.getText()).toBe(WRITTEN);

    // The same keys in the reply box send it: the check above is not empty.
    fireEvent.keyDown(editor.view.dom, { key: "Enter", ...modifier });
    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
  });

  it("does not empty the reply on Escape", async () => {
    const { editor, elsewhere } = await writingAReply();
    elsewhere.focus();

    fireEvent.keyDown(elsewhere, { key: "Escape" });

    expect(editor.getText()).toBe(WRITTEN);
    expect(replyEditor()).toBe(editor);

    // The same key in the reply box closes it, as it always did.
    fireEvent.keyDown(editor.view.dom, { key: "Escape" });
    await waitFor(() => expect(replyEditor()).toBeNull());
  });

  it("still takes the keys pressed with the focus nowhere", async () => {
    await writingAReply();

    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
  });

  it("leaves an Escape that something else already took", async () => {
    const { editor } = await writingAReply();
    const taken = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    };
    document.addEventListener("keydown", taken);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", taken);
    }

    expect(editor.getText()).toBe(WRITTEN);
    expect(replyEditor()).toBe(editor);
  });
});

describe("InlineReply: with the composer open over the conversation", () => {
  it("keeps what is written in the reply box when the assistant's draft opens the composer", async () => {
    const { editor } = await writingAReply();

    let answer: string | null = "";
    act(() => {
      answer = replyWithDraft(message, DRAFT, replyQuote("<p>Ci vediamo giovedì?</p>"));
    });

    // The draft went to the composer, once, above the quoted message...
    expect(answer).toBeNull();
    const composer = useComposerStore.getState();
    expect(composer.isOpen).toBe(true);
    expect(composer.bodyHtml.split("Gentile Sarah").length - 1).toBe(1);
    expect(composer.bodyHtml.indexOf("Gentile Sarah")).toBeLessThan(composer.bodyHtml.indexOf("Ci vediamo giovedì?"));
    // ...with nothing of the reply box in it, and the reply box as it was.
    expect(composer.bodyHtml).not.toContain(WRITTEN);
    expect(editor.getText()).toBe(WRITTEN);
    expect(replyEditor()).toBe(editor);
    const { doc } = editor.state;
    expect(findOwnText(doc).text).not.toBeNull();
    let quoted = 0;
    doc.descendants((node) => {
      if (node.type.name === QUOTED_MESSAGE_NODE) quoted++;
      return true;
    });
    expect(quoted).toBe(0);

    // A second draft is refused while the first is being read: nothing is replaced.
    expect(replyWithDraft(message, "Un'altra bozza.", "")).toBe(COMPOSER_BUSY);
    expect(useComposerStore.getState().bodyHtml).toBe(composer.bodyHtml);
  });

  it("does not send the reply box on Ctrl+Enter, nor empty it on Escape, wherever the key is pressed", async () => {
    const { editor, elsewhere } = await writingAReply();
    act(() => {
      replyWithDraft(message, DRAFT, replyQuote());
    });

    for (const target of [document.body, elsewhere]) {
      fireEvent.keyDown(target, { key: "Enter", ctrlKey: true });
      fireEvent.keyDown(target, { key: "Escape" });
    }
    await aMoment();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(editor.getText()).toBe(WRITTEN);
    expect(replyEditor()).toBe(editor);

    // Once the composer is closed the reply box has its keys back.
    act(() => useComposerStore.getState().closeComposer());
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
  });
});
