import type { Editor } from "@tiptap/core";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reply box mounted in the order of the real app: its first editor is
 * destroyed before the effects that close over it run, and a second one
 * replaces it (see renderWithLateEditorEffects).
 */

const { sendEmail, autoDraft } = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ success: true })),
  autoDraft: { isAutoDraftEnabled: vi.fn(), generateAutoDraft: vi.fn(), regenerateAutoDraft: vi.fn() },
}));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => true }));
vi.mock("@/services/ai/inlineWriting", () => ({
  rewriteText: vi.fn(),
  draftMessage: vi.fn(),
  translateWriting: vi.fn(),
  getWritingStyleForDraft: vi.fn(async () => null),
  prepareWritingStyle: vi.fn(async () => undefined),
}));
vi.mock("@/services/ai/writingStyleService", () => autoDraft);
vi.mock("@/services/emailActions", () => ({ sendEmail, archiveThread: vi.fn() }));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => (key === "undo_send_delay_seconds" ? "0" : null)),
  setSetting: vi.fn(async () => {}),
}));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature: vi.fn(async () => null) }));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount: vi.fn(async () => []) }));

import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import type { Thread } from "@/stores/threadStore";
import { renderWithLateEditorEffects, type LateMoment } from "@/test/lateEditorEffects";
import { createMockDbMessage } from "@/test/mocks";
import { InlineReply } from "./InlineReply";

const message = createMockDbMessage({
  id: "m1",
  thread_id: "t-1",
  account_id: "acc-1",
  from_address: "sarah@example.com",
  subject: "Riunione",
});
const thread = { id: "t-1", accountId: "acc-1", subject: "Riunione" } as Thread;

function replyEditor(): Editor {
  const element = document.querySelector(".ProseMirror") as (HTMLElement & { editor?: Editor }) | null;
  if (!element?.editor) throw new Error("the reply box is not open");
  return element.editor;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  autoDraft.isAutoDraftEnabled.mockResolvedValue(false);
  autoDraft.generateAutoDraft.mockResolvedValue(null);
  useComposerStore.getState().closeComposer();
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errors.mockRestore();
});

describe.each<LateMoment>(["before-layout-effects", "before-effects"])(
  "InlineReply, first editor destroyed %s",
  (moment) => {
    it("writes, drafts and sends with the editor that replaced it", async () => {
      autoDraft.isAutoDraftEnabled.mockResolvedValue(true);
      let deliver: (html: string) => void = () => {};
      autoDraft.generateAutoDraft.mockImplementation(() => new Promise<string>((resolve) => (deliver = resolve)));

      const view = renderWithLateEditorEffects(
        <InlineReply thread={thread} messages={[message]} accountId="acc-1" onSent={() => {}} />,
        moment,
      );
      expect(view.destroyedEarly).toBe(1);

      fireEvent.click(screen.getByRole("button", { name: "Rispondi" }));
      await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
      const editor = replyEditor();
      expect(editor.isDestroyed).toBe(false);

      // The automatic draft arrives later than the render that asked for it.
      await waitFor(() => expect(autoDraft.generateAutoDraft).toHaveBeenCalledTimes(1));
      await act(async () => {
        deliver("<p>Gentile Sarah, va bene alle dieci.</p>");
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      await waitFor(() => expect(editor.getText()).toBe("Gentile Sarah, va bene alle dieci."));
      // Writing with AI is ready on it too.
      await screen.findByRole("button", { name: "Scrivi con l'AI" });

      fireEvent.keyDown(editor.view.dom, { key: "Enter", ctrlKey: true });
      await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
      const raw = atob(String((sendEmail.mock.calls[0] as unknown[])[1]).replace(/-/g, "+").replace(/_/g, "/"));
      expect(raw).toContain("Gentile Sarah, va bene alle dieci.");
      expect(errors).not.toHaveBeenCalled();
    });

    it("stays quiet when a draft arrives after the conversation was left", async () => {
      autoDraft.isAutoDraftEnabled.mockResolvedValue(true);
      let deliver: (html: string) => void = () => {};
      autoDraft.generateAutoDraft.mockImplementation(() => new Promise<string>((resolve) => (deliver = resolve)));
      const view = renderWithLateEditorEffects(
        <InlineReply thread={thread} messages={[message]} accountId="acc-1" onSent={() => {}} />,
        moment,
      );
      fireEvent.click(screen.getByRole("button", { name: "Rispondi" }));
      await waitFor(() => expect(autoDraft.generateAutoDraft).toHaveBeenCalledTimes(1));
      const editor = replyEditor();

      view.unmount();
      await waitFor(() => expect(editor.isDestroyed).toBe(true));
      await act(async () => {
        deliver("<p>Arrivata tardi.</p>");
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });

      expect(errors).not.toHaveBeenCalled();
    });
  },
);
