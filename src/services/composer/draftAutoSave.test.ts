import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useComposerStore } from "@/stores/composerStore";
import { startAutoSave, stopAutoSave } from "./draftAutoSave";

// Mock emailActions instead of getGmailClient
vi.mock("@/services/emailActions", () => ({
  createDraft: vi.fn().mockResolvedValue({ success: true, data: { draftId: "draft-1" } }),
  updateDraft: vi.fn().mockResolvedValue({ success: true }),
}));

import { createMockAccountStoreState } from "@/test/mocks";

vi.mock("@/stores/accountStore", () => ({
  useAccountStore: {
    getState: () => createMockAccountStoreState({
      accounts: [{ id: "account-1", email: "test@example.com" }],
    }),
  },
}));

describe("draftAutoSave", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useComposerStore.setState({
      isOpen: true,
      mode: "new",
      to: ["recipient@example.com"],
      cc: [],
      bcc: [],
      subject: "Test",
      bodyHtml: "<p>Hello</p>",
      threadId: null,
      inReplyToMessageId: null,
      showCcBcc: false,
      draftId: null,
      undoSendTimer: null,
      undoSendVisible: false,
      attachments: [],
      lastSavedAt: null,
      isSaving: false,
      signatureHtml: "",
      signatureId: null,
    });
  });

  afterEach(() => {
    stopAutoSave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("starts and stops without error", () => {
    startAutoSave("account-1");
    stopAutoSave();
  });

  it("triggers save after debounce when body changes", async () => {
    startAutoSave("account-1");

    // Simulate a body change
    useComposerStore.getState().setBodyHtml("<p>Updated</p>");

    // Before debounce, draft should not be saved
    expect(useComposerStore.getState().draftId).toBeNull();

    // Advance past debounce
    await vi.advanceTimersByTimeAsync(3500);

    // Draft should now be saved
    expect(useComposerStore.getState().draftId).toBe("draft-1");
    expect(useComposerStore.getState().lastSavedAt).not.toBeNull();
  });

  it("saves the last words at once when the message is closed, and nothing once the auto-save was stopped", async () => {
    const { createDraft } = await import("@/services/emailActions");
    vi.mocked(createDraft).mockClear();
    startAutoSave("account-1");
    useComposerStore.getState().setBodyHtml("<p>Ultime parole</p>");
    useComposerStore.getState().closeComposer();
    await vi.advanceTimersByTimeAsync(0);
    expect(createDraft).toHaveBeenCalledTimes(1);

    useComposerStore.setState({ isOpen: true });
    useComposerStore.getState().setBodyHtml("<p>Da buttare</p>");
    stopAutoSave();
    useComposerStore.getState().closeComposer();
    await vi.advanceTimersByTimeAsync(5000);
    expect(createDraft).toHaveBeenCalledTimes(1);
  });

  it("does not save when composer is closed", async () => {
    startAutoSave("account-1");

    useComposerStore.setState({ isOpen: false });
    useComposerStore.getState().setSubject("Changed");

    await vi.advanceTimersByTimeAsync(3500);

    expect(useComposerStore.getState().draftId).toBeNull();
  });

  describe("when another message is opened over the one being written", () => {
    async function createDraftMock() {
      const { createDraft } = await import("@/services/emailActions");
      return vi.mocked(createDraft);
    }

    function decoded(raw: unknown): string {
      return atob(String(raw).replace(/-/g, "+").replace(/_/g, "/"));
    }

    it("saves what was written and not yet saved, at once, and keeps its draft away from the new message", async () => {
      const createDraft = await createDraftMock();
      createDraft.mockClear();
      useComposerStore.getState().openComposer({ subject: "Primo", bodyHtml: "<p>uno</p>" });
      startAutoSave("account-1");
      useComposerStore.getState().setBodyHtml("<p>uno, scritto a mano</p>");

      useComposerStore.getState().openComposer({ subject: "Secondo", bodyHtml: "<p>due</p>" });
      await vi.advanceTimersByTimeAsync(10);

      expect(createDraft).toHaveBeenCalledTimes(1);
      const saved = decoded(createDraft.mock.calls[0]![1]);
      expect(saved).toContain("Subject: Primo");
      expect(saved).toContain("uno, scritto a mano");

      await vi.advanceTimersByTimeAsync(10_000);
      // The id of that draft is not the new message's, which was not saved for having been opened.
      expect(useComposerStore.getState().draftId).toBeNull();
      expect(useComposerStore.getState().lastSavedAt).toBeNull();
      expect(createDraft).toHaveBeenCalledTimes(1);
    });

    it("updates the draft the first message already had", async () => {
      const { updateDraft } = await import("@/services/emailActions");
      vi.mocked(updateDraft).mockClear();
      useComposerStore.getState().openComposer({ subject: "Primo", bodyHtml: "<p>uno</p>", draftId: "draft-9" });
      startAutoSave("account-1");
      useComposerStore.getState().setSubject("Primo, corretto");

      useComposerStore.getState().openComposer({ subject: "Secondo", bodyHtml: "<p>due</p>" });
      await vi.advanceTimersByTimeAsync(10);

      expect(updateDraft).toHaveBeenCalledTimes(1);
      expect(vi.mocked(updateDraft).mock.calls[0]![1]).toBe("draft-9");
      expect(useComposerStore.getState().draftId).toBeNull();
    });

    it("saves nothing when the first message had no change waiting", async () => {
      const createDraft = await createDraftMock();
      createDraft.mockClear();
      useComposerStore.getState().openComposer({ subject: "Primo", bodyHtml: "<p>uno</p>" });
      startAutoSave("account-1");

      useComposerStore.getState().openComposer({ subject: "Secondo", bodyHtml: "<p>due</p>" });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(createDraft).not.toHaveBeenCalled();
    });

    it("saves the new message once the user changes it", async () => {
      const createDraft = await createDraftMock();
      createDraft.mockClear();
      useComposerStore.getState().openComposer({ subject: "Primo", bodyHtml: "<p>uno</p>" });
      startAutoSave("account-1");
      useComposerStore.getState().openComposer({ subject: "Secondo", bodyHtml: "<p>due</p>" });

      useComposerStore.getState().setBodyHtml("<p>due, cambiato</p>");
      await vi.advanceTimersByTimeAsync(3500);

      expect(createDraft).toHaveBeenCalledTimes(1);
      expect(decoded(createDraft.mock.calls[0]![1])).toContain("due, cambiato");
      expect(useComposerStore.getState().draftId).toBe("draft-1");
    });

    it("does not give a draft that finishes saving late to the message that replaced its own", async () => {
      const createDraft = await createDraftMock();
      createDraft.mockClear();
      let finish: (value: { success: boolean; data: { draftId: string } }) => void = () => {};
      createDraft.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve as typeof finish;
          }) as ReturnType<typeof createDraft>,
      );
      useComposerStore.getState().openComposer({ subject: "Primo", bodyHtml: "<p>uno</p>" });
      startAutoSave("account-1");
      useComposerStore.getState().setBodyHtml("<p>uno, cambiato</p>");
      await vi.advanceTimersByTimeAsync(3500);
      expect(createDraft).toHaveBeenCalledTimes(1);

      // The save is still on its way when the composer is given another message.
      useComposerStore.getState().openComposer({ subject: "Secondo", bodyHtml: "<p>due</p>" });
      finish({ success: true, data: { draftId: "draft-late" } });
      await vi.advanceTimersByTimeAsync(10);

      expect(useComposerStore.getState().draftId).toBeNull();
      expect(useComposerStore.getState().isSaving).toBe(false);
    });
  });
});
