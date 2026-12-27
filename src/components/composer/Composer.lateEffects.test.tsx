import type { Editor } from "@tiptap/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The composer's first opening in the order of the real app: its first
 * editor is destroyed before the effects that close over it run, and a
 * second one replaces it (see renderWithLateEditorEffects). The body is the
 * one the assistant hands over with "Usa come risposta".
 *
 * Everything is real (editor, toolbar, AI engine, autosave, the hand-off);
 * only the model, the database and the mail provider are replaced.
 */

const { writing, loadThreadMessagesForAi, createDraft, updateDraft, feature } = vi.hoisted(() => ({
  feature: { usable: true },
  writing: {
    rewriteText: vi.fn(),
    draftMessage: vi.fn(),
    translateWriting: vi.fn(),
    getWritingStyleForDraft: vi.fn(),
    prepareWritingStyle: vi.fn(),
  },
  loadThreadMessagesForAi: vi.fn(),
  createDraft: vi.fn(),
  updateDraft: vi.fn(),
}));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => feature.usable }));
vi.mock("@/services/ai/inlineWriting", () => writing);
vi.mock("@/services/ai/context", async (original) => ({
  ...(await original<typeof import("@/services/ai/context")>()),
  loadThreadMessagesForAi,
}));
vi.mock("./AddressInput", () => ({ AddressInput: () => null }));
vi.mock("./AttachmentPicker", () => ({ AttachmentPicker: () => null }));
vi.mock("./ScheduleSendDialog", () => ({ ScheduleSendDialog: () => null }));
vi.mock("./SignatureSelector", () => ({ SignatureSelector: () => null }));
vi.mock("@/services/emailActions", () => ({
  sendEmail: vi.fn(async () => ({ success: true })),
  archiveThread: vi.fn(),
  deleteDraft: vi.fn(),
  createDraft,
  updateDraft,
}));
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

import { COMPOSER_BUSY, replyWithDraft } from "@/components/assistant/replyHandoff";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import { createMockDbMessage } from "@/test/mocks";
import { renderWithLateEditorEffects, type LateMoment } from "@/test/lateEditorEffects";
import { ComposerInConversation } from "@/test/ComposerInConversation";
import { findOwnText, QUOTED_MESSAGE_NODE, rangeToPlainText } from "./ai/scope";
import { replyQuote } from "./ai/testEditor";

const DRAFT = "Gentile Sarah,\n\nva bene giovedì alle 10 nel vostro ufficio.";
const QUOTE = replyQuote("<p>Ci vediamo giovedì?</p><p>Sarah</p>");

const received = createMockDbMessage({
  id: "m1",
  thread_id: "t1",
  account_id: "acc-1",
  from_address: "sarah@example.com",
  reply_to: null,
  subject: "Riunione",
});

function composerEditor(): Editor {
  const element = document.querySelector(".ProseMirror") as (HTMLElement & { editor?: Editor }) | null;
  if (!element?.editor) throw new Error("the composer's editor is not on the page");
  return element.editor;
}

/** The text the user owns in the composer: what is written above the quoted message. */
function ownText(): string {
  const { doc } = composerEditor().state;
  const own = findOwnText(doc).text;
  return own ? rangeToPlainText(doc, own) : "";
}

function quotedNodes(): string[] {
  const found: string[] = [];
  composerEditor().state.doc.descendants((node) => {
    if (node.type.name === QUOTED_MESSAGE_NODE) found.push(node.textContent);
    return true;
  });
  return found;
}

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

let errors: ReturnType<typeof vi.spyOn>;
let calls: { args: unknown[]; resolve: (text: string) => void }[];

beforeEach(() => {
  vi.clearAllMocks();
  feature.usable = true;
  calls = [];
  writing.rewriteText.mockImplementation(
    (...args: unknown[]) => new Promise<string>((resolve) => calls.push({ args, resolve })),
  );
  writing.getWritingStyleForDraft.mockResolvedValue(null);
  writing.prepareWritingStyle.mockResolvedValue(undefined);
  loadThreadMessagesForAi.mockResolvedValue([received]);
  createDraft.mockResolvedValue({ data: { draftId: "d-1" } });
  updateDraft.mockResolvedValue({});
  useComposerStore.getState().closeComposer();
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errors.mockRestore();
  vi.useRealTimers();
});

/** "Usa come risposta" pressed with the composer never opened before: it is built already open. */
function firstOpening(moment: LateMoment) {
  expect(replyWithDraft(received, DRAFT, QUOTE)).toBeNull();
  const handedOver = useComposerStore.getState().bodyHtml;
  const view = renderWithLateEditorEffects(
    <ErrorBoundary name="Composer">
      <ComposerInConversation />
    </ErrorBoundary>,
    moment,
  );
  return { view, handedOver };
}

describe.each<LateMoment>(["before-layout-effects", "before-effects"])(
  "Composer opened by \"Usa come risposta\", first editor destroyed %s",
  (moment) => {
    it("shows the draft as the user's own text above the quoted message, without breaking", async () => {
      const { view, handedOver } = firstOpening(moment);

      // The real order happened: one editor was destroyed before its effects.
      expect(view.destroyedEarly).toBe(1);
      expect(screen.queryByText("Qualcosa è andato storto")).toBeNull();
      expect(errors).not.toHaveBeenCalled();

      await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
      const editor = composerEditor();
      expect(editor.isDestroyed).toBe(false);
      expect(editor.view.dom).toHaveAttribute("contenteditable", "true");

      // The draft, once, as ordinary paragraphs of the user's; the original once, in its block.
      expect(ownText()).toBe(DRAFT);
      expect(quotedNodes()).toHaveLength(1);
      expect(quotedNodes()[0]).toContain("Ci vediamo giovedì?");
      expect(quotedNodes()[0]).not.toContain("Gentile Sarah");
      expect(editor.getText().split("Gentile Sarah").length - 1).toBe(1);
      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
      expect(editor.state.doc.firstChild?.textContent).toBe("Gentile Sarah,");

      // Loading it changed nothing of what was handed over.
      expect(useComposerStore.getState()).toMatchObject({
        isOpen: true,
        mode: "reply",
        to: ["sarah@example.com"],
        subject: "Re: Riunione",
        bodyHtml: handedOver,
      });
      expect(screen.queryByText("Qualcosa è andato storto")).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    });

    it("lets the user change the draft, and saves what they wrote with the quote under it", async () => {
      firstOpening(moment);
      await screen.findByRole("button", { name: "Scrivi con l'AI" });
      const editor = composerEditor();

      act(() => {
        editor.commands.insertContentAt(1, "Aggiunto da me. ");
      });

      expect(ownText()).toBe(`Aggiunto da me. ${DRAFT}`);
      const saved = useComposerStore.getState().bodyHtml;
      expect(saved).toContain("Aggiunto da me. Gentile Sarah,");
      expect(saved).toContain("data-quoted-message");
      expect(saved.indexOf("Gentile Sarah")).toBeLessThan(saved.indexOf("data-quoted-message"));
      expect(errors).not.toHaveBeenCalled();
    });

    it("writes with AI on the draft only, not on the quoted message", async () => {
      firstOpening(moment);
      fireEvent.click(await screen.findByRole("button", { name: "Scrivi con l'AI" }));
      const row = await screen.findByTestId("ai-writing-row");

      fireEvent.click(within(row).getByRole("button", { name: "Accorcia" }));

      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]?.args[0]).toBe(DRAFT);
      await act(async () => {
        calls[0]?.resolve("Gentile Sarah, va bene giovedì alle 10.");
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      await waitFor(() => expect(ownText()).toBe("Gentile Sarah, va bene giovedì alle 10."));
      expect(quotedNodes()).toHaveLength(1);
      expect(quotedNodes()[0]).toContain("Ci vediamo giovedì?");
      expect(errors).not.toHaveBeenCalled();
    });

    it("refuses a second draft while this one is being written, and keeps it", async () => {
      firstOpening(moment);
      await screen.findByRole("button", { name: "Scrivi con l'AI" });

      let answer: string | null = null;
      act(() => {
        answer = replyWithDraft(received, "Un'altra bozza.", QUOTE);
      });

      expect(answer).toBe(COMPOSER_BUSY);
      expect(ownText()).toBe(DRAFT);
    });
  },
);
