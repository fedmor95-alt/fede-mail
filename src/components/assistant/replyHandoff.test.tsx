import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";

/**
 * A draft written by the assistant must really land in the reply editor.
 * The editor here is the real one (TipTap is not faked): the composer is
 * built once and reused, so the text has to arrive at every opening, not
 * only at the first.
 */

vi.mock("@/components/composer/EditorToolbar", () => ({ EditorToolbar: () => null }));
vi.mock("@/components/composer/AiAssistPanel", () => ({ AiAssistPanel: () => null }));
vi.mock("@/components/composer/AddressInput", () => ({ AddressInput: () => null }));
vi.mock("@/components/composer/AttachmentPicker", () => ({ AttachmentPicker: () => null }));
vi.mock("@/components/composer/ScheduleSendDialog", () => ({ ScheduleSendDialog: () => null }));
vi.mock("@/components/composer/SignatureSelector", () => ({ SignatureSelector: () => null }));
vi.mock("@/components/composer/TemplatePicker", () => ({ TemplatePicker: () => null }));
vi.mock("@/services/emailActions", () => ({ sendEmail: vi.fn(), archiveThread: vi.fn(), deleteDraft: vi.fn() }));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/scheduledEmails", () => ({ insertScheduledEmail: vi.fn() }));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature: vi.fn().mockResolvedValue(null) }));
vi.mock("@/services/db/sendAsAliases", () => ({
  getAliasesForAccount: vi.fn().mockResolvedValue([]),
  mapDbAlias: (alias: unknown) => alias,
}));
vi.mock("@/services/db/templates", () => ({ getTemplatesForAccount: vi.fn().mockResolvedValue([]) }));
vi.mock("@/services/composer/draftAutoSave", () => ({ startAutoSave: vi.fn(), stopAutoSave: vi.fn() }));

import { Composer } from "@/components/composer/Composer";
import { sendEmail } from "@/services/emailActions";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import { createMockDbMessage } from "@/test/mocks";
import { COMPOSER_BUSY, replyWithDraft } from "./replyHandoff";

const QUOTE = '<br><br><div style="border-left:2px solid #ccc">Il 20/12/2026, Sarah ha scritto:<br>Ci vediamo giovedì?</div>';

const lastMessage = (threadId: string) =>
  createMockDbMessage({
    id: "m1",
    thread_id: threadId,
    account_id: "acc-1",
    from_address: "sarah@example.com",
    reply_to: null,
    subject: "Riunione",
  });

/** What ThreadView does with a draft the assistant wrote. */
function useAsReply(draft: string, threadId: string) {
  return replyWithDraft(lastMessage(threadId), draft, QUOTE);
}

const editor = () => document.querySelector(".ProseMirror");
const editorText = () => editor()?.textContent ?? "";

async function editorShown() {
  await waitFor(() => expect(editor()).not.toBeNull());
}

async function closeComposer() {
  act(() => useComposerStore.getState().closeComposer());
  await waitFor(() => expect(editor()).toBeNull());
}

beforeEach(() => {
  vi.clearAllMocks();
  useComposerStore.getState().closeComposer();
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
});

describe("a draft used as a reply", () => {
  it("opens a reply to the last message of the conversation", () => {
    expect(useAsReply("Va bene giovedì.", "t1")).toBeNull();
    expect(useComposerStore.getState()).toMatchObject({
      isOpen: true,
      mode: "reply",
      to: ["sarah@example.com"],
      subject: "Re: Riunione",
      threadId: "t1",
      inReplyToMessageId: "m1",
    });
    expect(useComposerStore.getState().bodyHtml).toBe(`<p>Va bene giovedì.</p>${QUOTE}`);
  });

  it("answers the address the sender asked replies for", () => {
    replyWithDraft({ ...lastMessage("t1"), reply_to: "ufficio@example.com" }, "Va bene.", QUOTE);
    expect(useComposerStore.getState().to).toEqual(["ufficio@example.com"]);
  });

  it("is in the editor at the first opening, as text that can be changed", async () => {
    // The composer is loaded the first time it is asked for, already open.
    expect(useAsReply("Gentile Sarah,\n\nva bene giovedì.", "t1")).toBeNull();
    render(<Composer />);
    await editorShown();

    expect(editorText()).toContain("Gentile Sarah,");
    expect(editorText()).toContain("va bene giovedì.");
    expect(editorText()).toContain("Ci vediamo giovedì?");
    expect(editor()?.querySelectorAll("p")[0]).toHaveTextContent("Gentile Sarah,");
    expect(editor()).toHaveAttribute("contenteditable", "true");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("is in the editor at every later opening too, in place of what was there before", async () => {
    useAsReply("Prima bozza per Sarah.", "t1");
    render(<Composer />);
    await editorShown();
    expect(editorText()).toContain("Prima bozza per Sarah.");
    await closeComposer();

    act(() => useAsReply("Seconda bozza, per un'altra conversazione.", "t2"));
    await editorShown();
    await waitFor(() => expect(editorText()).toContain("Seconda bozza, per un'altra conversazione."));
    expect(editorText()).not.toContain("Prima bozza");
    // The store was not rewritten by the loading: it still holds what was handed over.
    expect(useComposerStore.getState().bodyHtml.startsWith("<p>Seconda bozza, per un'altra conversazione.</p>")).toBe(true);
    await closeComposer();

    // An empty new message after a draft starts empty.
    act(() => useComposerStore.getState().openComposer());
    await editorShown();
    await waitFor(() => expect(editorText()).toBe(""));
    expect(sendEmail).not.toHaveBeenCalled();
  });

  // The editor takes its text only when the composer opens: a draft handed to
  // an open composer would leave the old text under the new recipients and subject.
  it("never replaces a message that is being written: it says so and leaves it alone", async () => {
    act(() =>
      useComposerStore.getState().openComposer({
        mode: "new",
        to: ["commercialista@example.com"],
        subject: "Documenti per la dichiarazione",
        bodyHtml: "<p>Buongiorno, le mando i documenti.</p>",
      }),
    );
    render(<Composer />);
    await editorShown();
    await waitFor(() => expect(editorText()).toContain("Buongiorno, le mando i documenti."));

    let said: string | null = null;
    act(() => {
      said = useAsReply("Gentile Sarah, va bene giovedì.", "t1");
    });

    expect(said).toBe(COMPOSER_BUSY);
    expect(COMPOSER_BUSY).toMatch(/^Stai già scrivendo un messaggio/);
    expect(useComposerStore.getState()).toMatchObject({
      isOpen: true,
      mode: "new",
      to: ["commercialista@example.com"],
      subject: "Documenti per la dichiarazione",
      threadId: null,
      inReplyToMessageId: null,
    });
    expect(editorText()).toContain("Buongiorno, le mando i documenti.");
    expect(editorText()).not.toContain("Gentile Sarah");

    // Once that message is closed, the same draft goes in.
    await closeComposer();
    act(() => {
      said = useAsReply("Gentile Sarah, va bene giovedì.", "t1");
    });
    expect(said).toBeNull();
    await editorShown();
    await waitFor(() => expect(editorText()).toContain("Gentile Sarah, va bene giovedì."));
    expect(useComposerStore.getState().to).toEqual(["sarah@example.com"]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("puts nothing in the editor that the draft carried as markup", async () => {
    useAsReply('Ciao <img src=x onerror="alert(1)"> <script>alert(2)</script>', "t1");
    render(<Composer />);
    await editorShown();
    // (The editor adds separator images of its own next to line breaks: those are not the draft's.)
    const images = [...(editor()?.querySelectorAll("img") ?? [])];
    expect(images.filter((img) => !img.classList.contains("ProseMirror-separator")).map((img) => img.outerHTML)).toEqual([]);
    expect(editor()?.querySelector("[onerror]")).toBeNull();
    expect(editor()?.querySelector("script")).toBeNull();
    expect(editorText()).toContain('<img src=x onerror="alert(1)">');
  });
});
