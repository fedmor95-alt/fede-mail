import { create } from "zustand";
import { useAccountStore } from "./accountStore";

export type ComposerMode = "new" | "reply" | "replyAll" | "forward";
export type ComposerViewMode = "modal" | "fullpage";

export interface ComposerAttachment {
  id: string;
  file: File;
  filename: string;
  mimeType: string;
  size: number;
  content: string; // base64
}

export interface ComposerState {
  isOpen: boolean;
  mode: ComposerMode;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyHtml: string;
  threadId: string | null;
  /**
   * The mail account the thread being answered lives in. It is fixed when
   * the composer opens and does not follow the account picked in "Da".
   */
  threadAccountId: string | null;
  inReplyToMessageId: string | null;
  showCcBcc: boolean;
  draftId: string | null;
  undoSendTimer: ReturnType<typeof setTimeout> | null;
  undoSendVisible: boolean;
  /** Opens again the message "Annulla" stops, while it still can. */
  undoSendReopen: (() => void) | null;
  /** Why the last message could not be sent, until it is read. */
  sendError: string | null;
  attachments: ComposerAttachment[];
  lastSavedAt: number | null;
  isSaving: boolean;
  fromEmail: string | null;
  viewMode: ComposerViewMode;
  signatureHtml: string;
  signatureId: string | null;
  /**
   * How many times the composer has been opened. The editor outlives the
   * composer window, so it takes the new body whenever this changes: also
   * when `openComposer` is called while the composer is already open.
   */
  openCount: number;

  openComposer: (opts?: {
    mode?: ComposerMode;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    bodyHtml?: string;
    threadId?: string | null;
    /** Defaults to the active account, which is the one whose thread is open. */
    threadAccountId?: string | null;
    inReplyToMessageId?: string | null;
    draftId?: string | null;
  }) => void;
  closeComposer: () => void;
  setTo: (to: string[]) => void;
  setCc: (cc: string[]) => void;
  setBcc: (bcc: string[]) => void;
  setSubject: (subject: string) => void;
  setBodyHtml: (bodyHtml: string) => void;
  setShowCcBcc: (show: boolean) => void;
  setDraftId: (id: string | null) => void;
  setUndoSendTimer: (timer: ReturnType<typeof setTimeout> | null) => void;
  setUndoSendVisible: (visible: boolean) => void;
  addAttachment: (attachment: ComposerAttachment) => void;
  removeAttachment: (id: string) => void;
  clearAttachments: () => void;
  setLastSavedAt: (ts: number | null) => void;
  setIsSaving: (saving: boolean) => void;
  setFromEmail: (email: string | null) => void;
  setViewMode: (mode: ComposerViewMode) => void;
  setSignatureHtml: (html: string) => void;
  setSignatureId: (id: string | null) => void;
}

export const useComposerStore = create<ComposerState>((set, get) => ({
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
  undoSendReopen: null,
  sendError: null,
  attachments: [],
  viewMode: "modal",
  fromEmail: null,
  lastSavedAt: null,
  isSaving: false,
  signatureHtml: "",
  signatureId: null,
  openCount: 0,

  openComposer: (opts) => {
    // A blank message asked for while one is being written ("Scrivi"
    // pressed again, the global shortcut): the message on screen stays.
    // A call that says what to open replaces it.
    const current = get();
    if (!opts && current.isOpen) {
      // A reply is written inside its conversation, with the rest of the app
      // in use: the new message gets a window of its own beside it.
      if (current.mode !== "new" && current.viewMode === "modal") {
        import("@/services/composer/composerWindow")
          .then(({ openComposerWindow }) => openComposerWindow())
          .catch((err) => console.error("Failed to open a new message window:", err));
      }
      return;
    }
    set((state) => {
      return {
        isOpen: true,
        openCount: state.openCount + 1,
        mode: opts?.mode ?? "new",
        to: opts?.to ?? [],
        cc: opts?.cc ?? [],
        bcc: opts?.bcc ?? [],
        subject: opts?.subject ?? "",
        bodyHtml: opts?.bodyHtml ?? "",
        threadId: opts?.threadId ?? null,
        threadAccountId: opts?.threadId
          ? (opts.threadAccountId ?? useAccountStore.getState().activeAccountId)
          : null,
        inReplyToMessageId: opts?.inReplyToMessageId ?? null,
        showCcBcc: (opts?.cc?.length ?? 0) > 0 || (opts?.bcc?.length ?? 0) > 0,
        draftId: opts?.draftId ?? null,
        viewMode: "modal",
        fromEmail: null,
        attachments: [],
        lastSavedAt: null,
        isSaving: false,
        signatureHtml: "",
        signatureId: null,
      };
    });
  },
  closeComposer: () =>
    set({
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
      viewMode: "modal",
      fromEmail: null,
      attachments: [],
      lastSavedAt: null,
      isSaving: false,
      signatureHtml: "",
      signatureId: null,
    }),
  setTo: (to) => set({ to }),
  setCc: (cc) => set({ cc }),
  setBcc: (bcc) => set({ bcc }),
  setSubject: (subject) => set({ subject }),
  setBodyHtml: (bodyHtml) => set({ bodyHtml }),
  setShowCcBcc: (showCcBcc) => set({ showCcBcc }),
  setDraftId: (draftId) => set({ draftId }),
  setUndoSendTimer: (undoSendTimer) => set({ undoSendTimer }),
  setUndoSendVisible: (undoSendVisible) => set({ undoSendVisible }),
  addAttachment: (attachment) =>
    set((state) => ({ attachments: [...state.attachments, attachment] })),
  removeAttachment: (id) =>
    set((state) => ({
      attachments: state.attachments.filter((a) => a.id !== id),
    })),
  clearAttachments: () => set({ attachments: [] }),
  setLastSavedAt: (lastSavedAt) => set({ lastSavedAt }),
  setIsSaving: (isSaving) => set({ isSaving }),
  setFromEmail: (fromEmail) => set({ fromEmail }),
  setViewMode: (viewMode) => set({ viewMode }),
  setSignatureHtml: (signatureHtml) => set({ signatureHtml }),
  setSignatureId: (signatureId) => set({ signatureId }),
}));
