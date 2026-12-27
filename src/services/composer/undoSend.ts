import { openComposerWindow } from "./composerWindow";
import { useComposerStore, type ComposerState } from "@/stores/composerStore";

/**
 * Sends a message after the time in which "Annulla" can stop it. `reopen`
 * puts the message back on screen when it is stopped.
 */
export function sendWithUndo(delayMs: number, send: () => Promise<void>, reopen: () => void): void {
  const store = useComposerStore.getState;
  const timer = setTimeout(async () => {
    // From here on it is too late to stop it. (Another message sent
    // meanwhile has its own timer, which stays.)
    if (store().undoSendTimer === timer) {
      useComposerStore.setState({ undoSendTimer: null, undoSendReopen: null });
    }
    try {
      await send();
    } finally {
      if (!store().undoSendTimer) store().setUndoSendVisible(false);
    }
  }, delayMs);
  useComposerStore.setState({ undoSendTimer: timer, undoSendReopen: reopen, undoSendVisible: true });
}

/** "Annulla": the message does not leave, and is open again as it was. */
export function undoSend(): void {
  const { undoSendTimer, undoSendReopen } = useComposerStore.getState();
  // Already leaving: there is nothing to stop.
  if (!undoSendTimer) return;
  clearTimeout(undoSendTimer);
  // Reopened first: a window of its own closes when it has neither a message nor a sending.
  undoSendReopen?.();
  useComposerStore.setState({ undoSendTimer: null, undoSendReopen: null, undoSendVisible: false });
}

export type StoppedMessage = Pick<
  ComposerState,
  | "mode"
  | "to"
  | "cc"
  | "bcc"
  | "subject"
  | "bodyHtml"
  | "threadId"
  | "threadAccountId"
  | "inReplyToMessageId"
  | "draftId"
  | "fromEmail"
> &
  Partial<Pick<ComposerState, "attachments" | "viewMode">>;

/**
 * Opens a stopped message again. With another message open by now, that one
 * stays and this one gets a window of its own, unless it holds what a window
 * cannot be given (`stayHere`, attachments): then it takes the place of the
 * other, which the auto-save keeps among the drafts.
 */
export function reopenMessage(message: StoppedMessage, stayHere = false): void {
  const { attachments = [], viewMode = "modal", ...rest } = message;
  if (useComposerStore.getState().isOpen && !stayHere && attachments.length === 0) {
    openComposerWindow(rest).catch((err) => {
      console.error("Failed to reopen the message in a window:", err);
      reopenMessage(message, true);
    });
    return;
  }
  useComposerStore.getState().openComposer(rest);
  useComposerStore.setState({ attachments, viewMode, fromEmail: rest.fromEmail });
  const { openCount } = useComposerStore.getState();
  // Its last words may not be in the draft yet: once the auto-save follows
  // the message, it is told that there is something to save.
  setTimeout(() => {
    const now = useComposerStore.getState();
    if (now.isOpen && now.openCount === openCount) now.setTo([...now.to]);
  }, 200);
}
