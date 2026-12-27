import { invoke } from "@tauri-apps/api/core";
import { sendEmail } from "@/services/emailActions";
import { openComposerWindow } from "./composerWindow";
import { useComposerStore, type ComposerState } from "@/stores/composerStore";

type Timer = ReturnType<typeof setTimeout>;
/** Messages that can still be stopped, with what makes each leave. */
const waiting = new Map<Timer, () => Promise<void>>();
/** Messages that are leaving. */
const leaving = new Set<Promise<void>>();

/**
 * Sends a message after the time in which "Annulla" can stop it. `reopen`
 * puts the message back on screen when it is stopped. Until it has left, or
 * is stopped, the app does not quit.
 */
export function sendWithUndo(delayMs: number, send: () => Promise<void>, reopen: () => void): void {
  const store = useComposerStore.getState;
  const leave = async () => {
    waiting.delete(timer);
    // From here on it is too late to stop it. (Another message sent
    // meanwhile has its own timer, which stays.)
    if (store().undoSendTimer === timer) {
      useComposerStore.setState({ undoSendTimer: null, undoSendReopen: null });
    }
    try {
      await send();
    } finally {
      await invoke("release_quit").catch(() => {});
      if (!store().undoSendTimer) store().setUndoSendVisible(false);
    }
  };
  const start = () => {
    const sending = leave().catch((err) => console.error("Failed to send:", err));
    leaving.add(sending);
    return sending.finally(() => leaving.delete(sending));
  };
  const timer: Timer = setTimeout(start, delayMs);
  waiting.set(timer, start);
  invoke("hold_quit").catch(() => {});
  useComposerStore.setState({ undoSendTimer: timer, undoSendReopen: reopen, undoSendVisible: true, sendError: null });
}

/**
 * Sends a message, or queues it when there is no connection. One that cannot
 * leave is not lost: the user is told, and `reopen` puts it back on screen.
 */
export async function sendOrReopen(
  accountId: string,
  raw: string,
  threadId: string | undefined,
  reopen: () => void,
): Promise<boolean> {
  let error: string;
  try {
    const result = await sendEmail(accountId, raw, threadId);
    if (result.success) return true;
    error = result.error ?? "";
  } catch (err) {
    console.error("Failed to send email:", err);
    error = err instanceof Error ? err.message : String(err);
  }
  useComposerStore.setState({ sendError: error });
  reopen();
  return false;
}

/** The app is closing: what waits leaves now, and this ends when everything has left. */
export async function finishSending(): Promise<void> {
  for (const [timer, start] of [...waiting]) {
    clearTimeout(timer);
    void start();
  }
  await Promise.all(leaving);
}

/** "Annulla": the message does not leave, and is open again as it was. */
export function undoSend(): void {
  const { undoSendTimer, undoSendReopen } = useComposerStore.getState();
  // Already leaving: there is nothing to stop.
  if (!undoSendTimer) return;
  clearTimeout(undoSendTimer);
  waiting.delete(undoSendTimer);
  invoke("release_quit").catch(() => {});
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
