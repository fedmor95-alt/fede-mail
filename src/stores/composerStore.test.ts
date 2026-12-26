import { describe, it, expect, beforeEach } from "vitest";
import { useComposerStore } from "./composerStore";
import { useAccountStore } from "./accountStore";

describe("composerStore", () => {
  beforeEach(() => {
    useComposerStore.setState({
      isOpen: false,
      mode: "new",
      to: [],
      cc: [],
      bcc: [],
      subject: "",
      bodyHtml: "",
      threadId: null,
      threadAccountId: null,
      inReplyToMessageId: null,
      showCcBcc: false,
      draftId: null,
      undoSendTimer: null,
      undoSendVisible: false,
      attachments: [],
      lastSavedAt: null,
      isSaving: false,
      viewMode: "modal",
      signatureHtml: "",
      signatureId: null,
    });
  });

  describe("the account of the thread being answered", () => {
    beforeEach(() => {
      useAccountStore.setState({ activeAccountId: "acc-work" });
    });

    it("is the active account when the composer opens for a thread", () => {
      useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1" });
      expect(useComposerStore.getState().threadAccountId).toBe("acc-work");
    });

    it("does not follow the active account afterwards", () => {
      useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1" });

      useAccountStore.setState({ activeAccountId: "acc-home" });
      useComposerStore.getState().setFromEmail("me@home.example");

      expect(useComposerStore.getState().threadAccountId).toBe("acc-work");
    });

    it("is the one the caller names", () => {
      useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1", threadAccountId: "acc-home" });
      expect(useComposerStore.getState().threadAccountId).toBe("acc-home");
    });

    it("is nothing for a message that answers no thread, and after closing", () => {
      useComposerStore.getState().openComposer({ mode: "new", threadAccountId: "acc-home" });
      expect(useComposerStore.getState().threadAccountId).toBeNull();

      useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1" });
      useComposerStore.getState().closeComposer();
      expect(useComposerStore.getState().threadAccountId).toBeNull();
    });
  });

  it("starts closed", () => {
    const state = useComposerStore.getState();
    expect(state.isOpen).toBe(false);
    expect(state.mode).toBe("new");
    expect(state.to).toEqual([]);
  });

  it("counts every opening, so that an open composer notices it was given a new message", () => {
    const before = useComposerStore.getState().openCount;
    useComposerStore.getState().openComposer({ bodyHtml: "<p>uno</p>" });
    useComposerStore.getState().openComposer({ bodyHtml: "<p>due</p>" });
    expect(useComposerStore.getState().openCount).toBe(before + 2);
    useComposerStore.getState().closeComposer();
    expect(useComposerStore.getState().openCount).toBe(before + 2);
  });

  it("keeps the message on screen when a blank one is asked for while it is open", () => {
    useComposerStore.getState().openComposer({ subject: "Oggetto", bodyHtml: "<p>scritto</p>", to: ["a@b.com"] });
    useComposerStore.getState().setBodyHtml("<p>scritto e riscritto</p>");
    const before = useComposerStore.getState();

    // "Scrivi" pressed again, the keyboard shortcut, the system-wide one.
    useComposerStore.getState().openComposer();

    expect(useComposerStore.getState()).toBe(before);
    expect(useComposerStore.getState().bodyHtml).toBe("<p>scritto e riscritto</p>");

    // A call that says what to open still replaces it, whatever it leaves out.
    useComposerStore.getState().openComposer({ mode: "reply", threadId: "t-1" });
    expect(useComposerStore.getState()).toMatchObject({ mode: "reply", bodyHtml: "", subject: "", to: [] });
    expect(useComposerStore.getState().openCount).toBe(before.openCount + 1);

    // And once closed, a blank message opens as ever.
    useComposerStore.getState().closeComposer();
    useComposerStore.getState().openComposer();
    expect(useComposerStore.getState()).toMatchObject({ isOpen: true, mode: "new", bodyHtml: "" });
  });

  it("opens with default values", () => {
    useComposerStore.getState().openComposer();
    const state = useComposerStore.getState();
    expect(state.isOpen).toBe(true);
    expect(state.mode).toBe("new");
    expect(state.to).toEqual([]);
    expect(state.subject).toBe("");
  });

  it("opens with custom values for reply", () => {
    useComposerStore.getState().openComposer({
      mode: "reply",
      to: ["user@example.com"],
      subject: "Re: Test",
      bodyHtml: "<p>quoted</p>",
      threadId: "thread-1",
      inReplyToMessageId: "msg-1",
    });
    const state = useComposerStore.getState();
    expect(state.isOpen).toBe(true);
    expect(state.mode).toBe("reply");
    expect(state.to).toEqual(["user@example.com"]);
    expect(state.subject).toBe("Re: Test");
    expect(state.threadId).toBe("thread-1");
    expect(state.inReplyToMessageId).toBe("msg-1");
  });

  it("opens with cc shows cc/bcc fields", () => {
    useComposerStore.getState().openComposer({
      mode: "replyAll",
      to: ["a@b.com"],
      cc: ["c@d.com"],
    });
    const state = useComposerStore.getState();
    expect(state.showCcBcc).toBe(true);
    expect(state.cc).toEqual(["c@d.com"]);
  });

  it("closes and resets all fields", () => {
    useComposerStore.getState().openComposer({
      mode: "reply",
      to: ["user@example.com"],
      subject: "Re: Test",
    });
    useComposerStore.getState().closeComposer();
    const state = useComposerStore.getState();
    expect(state.isOpen).toBe(false);
    expect(state.to).toEqual([]);
    expect(state.subject).toBe("");
    expect(state.threadId).toBeNull();
  });

  it("updates individual fields", () => {
    useComposerStore.getState().openComposer();
    useComposerStore.getState().setTo(["a@b.com"]);
    useComposerStore.getState().setCc(["c@d.com"]);
    useComposerStore.getState().setBcc(["e@f.com"]);
    useComposerStore.getState().setSubject("Test Subject");
    useComposerStore.getState().setBodyHtml("<p>Hello</p>");

    const state = useComposerStore.getState();
    expect(state.to).toEqual(["a@b.com"]);
    expect(state.cc).toEqual(["c@d.com"]);
    expect(state.bcc).toEqual(["e@f.com"]);
    expect(state.subject).toBe("Test Subject");
    expect(state.bodyHtml).toBe("<p>Hello</p>");
  });

  it("manages undo send visibility", () => {
    useComposerStore.getState().setUndoSendVisible(true);
    expect(useComposerStore.getState().undoSendVisible).toBe(true);
    useComposerStore.getState().setUndoSendVisible(false);
    expect(useComposerStore.getState().undoSendVisible).toBe(false);
  });

  it("adds and removes attachments", () => {
    const attachment = {
      id: "att-1",
      file: new File(["content"], "test.txt"),
      filename: "test.txt",
      mimeType: "text/plain",
      size: 7,
      content: "Y29udGVudA==",
    };

    useComposerStore.getState().addAttachment(attachment);
    expect(useComposerStore.getState().attachments).toHaveLength(1);
    expect(useComposerStore.getState().attachments[0]?.filename).toBe("test.txt");

    useComposerStore.getState().removeAttachment("att-1");
    expect(useComposerStore.getState().attachments).toHaveLength(0);
  });

  it("clears attachments", () => {
    useComposerStore.getState().addAttachment({
      id: "att-1",
      file: new File(["a"], "a.txt"),
      filename: "a.txt",
      mimeType: "text/plain",
      size: 1,
      content: "YQ==",
    });
    useComposerStore.getState().addAttachment({
      id: "att-2",
      file: new File(["b"], "b.txt"),
      filename: "b.txt",
      mimeType: "text/plain",
      size: 1,
      content: "Yg==",
    });
    expect(useComposerStore.getState().attachments).toHaveLength(2);

    useComposerStore.getState().clearAttachments();
    expect(useComposerStore.getState().attachments).toHaveLength(0);
  });

  it("resets attachments when composer opens and closes", () => {
    useComposerStore.getState().addAttachment({
      id: "att-1",
      file: new File(["x"], "x.txt"),
      filename: "x.txt",
      mimeType: "text/plain",
      size: 1,
      content: "eA==",
    });

    useComposerStore.getState().openComposer();
    expect(useComposerStore.getState().attachments).toHaveLength(0);

    useComposerStore.getState().addAttachment({
      id: "att-2",
      file: new File(["y"], "y.txt"),
      filename: "y.txt",
      mimeType: "text/plain",
      size: 1,
      content: "eQ==",
    });

    useComposerStore.getState().closeComposer();
    expect(useComposerStore.getState().attachments).toHaveLength(0);
  });

  it("manages draft auto-save state", () => {
    useComposerStore.getState().setIsSaving(true);
    expect(useComposerStore.getState().isSaving).toBe(true);

    const ts = Date.now();
    useComposerStore.getState().setLastSavedAt(ts);
    expect(useComposerStore.getState().lastSavedAt).toBe(ts);

    useComposerStore.getState().setIsSaving(false);
    expect(useComposerStore.getState().isSaving).toBe(false);
  });

  it("resets draft state on open/close", () => {
    useComposerStore.getState().setIsSaving(true);
    useComposerStore.getState().setLastSavedAt(12345);
    useComposerStore.getState().setSignatureHtml("<p>Sig</p>");
    useComposerStore.getState().setSignatureId("sig-1");

    useComposerStore.getState().openComposer();
    expect(useComposerStore.getState().isSaving).toBe(false);
    expect(useComposerStore.getState().lastSavedAt).toBeNull();
    expect(useComposerStore.getState().signatureHtml).toBe("");
    expect(useComposerStore.getState().signatureId).toBeNull();

    useComposerStore.getState().setSignatureHtml("<p>Sig2</p>");
    useComposerStore.getState().setSignatureId("sig-2");

    useComposerStore.getState().closeComposer();
    expect(useComposerStore.getState().signatureHtml).toBe("");
    expect(useComposerStore.getState().signatureId).toBeNull();
  });

  it("manages signature state", () => {
    useComposerStore.getState().setSignatureHtml("<p>My Signature</p>");
    expect(useComposerStore.getState().signatureHtml).toBe("<p>My Signature</p>");

    useComposerStore.getState().setSignatureId("sig-1");
    expect(useComposerStore.getState().signatureId).toBe("sig-1");
  });

  it("viewMode defaults to modal", () => {
    expect(useComposerStore.getState().viewMode).toBe("modal");
  });

  it("setViewMode updates viewMode", () => {
    useComposerStore.getState().setViewMode("fullpage");
    expect(useComposerStore.getState().viewMode).toBe("fullpage");

    useComposerStore.getState().setViewMode("modal");
    expect(useComposerStore.getState().viewMode).toBe("modal");
  });

  it("closeComposer resets viewMode to modal", () => {
    useComposerStore.getState().setViewMode("fullpage");
    useComposerStore.getState().closeComposer();
    expect(useComposerStore.getState().viewMode).toBe("modal");
  });

  it("openComposer resets viewMode to modal", () => {
    useComposerStore.getState().setViewMode("fullpage");
    useComposerStore.getState().openComposer();
    expect(useComposerStore.getState().viewMode).toBe("modal");
  });
});
