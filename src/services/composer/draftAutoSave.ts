import { useComposerStore } from "@/stores/composerStore";
import { createDraft as createDraftAction, updateDraft as updateDraftAction } from "@/services/emailActions";
import { buildRawEmail } from "@/utils/emailBuilder";
import { useAccountStore } from "@/stores/accountStore";

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribe: (() => void) | null = null;
let currentAccountId: string | null = null;

const DEBOUNCE_MS = 3000;

type ComposerSnapshot = ReturnType<typeof useComposerStore.getState>;

/** Whether the composer still holds the message `snapshot` was taken of. */
function isStillOpen(snapshot: ComposerSnapshot): boolean {
  const current = useComposerStore.getState();
  return current.isOpen && current.openCount === snapshot.openCount;
}

/**
 * Saves a message as a draft. What the save learns (the draft's id, when it
 * was saved) is written back only while the composer still holds that
 * message: a draft saved for a message that has since been replaced must not
 * give its id to the message that took its place.
 */
async function saveSnapshot(state: ComposerSnapshot, accountId: string | null): Promise<void> {
  if (!state.isOpen || !accountId) return;

  const accounts = useAccountStore.getState().accounts;
  const account = accounts.find((a) => a.id === accountId);
  if (!account) return;

  // Don't save empty drafts
  if (!state.bodyHtml && !state.subject && state.to.length === 0) return;

  if (isStillOpen(state)) state.setIsSaving(true);

  try {
    const raw = buildRawEmail({
      from: account.email,
      to: state.to.length > 0 ? state.to : [""],
      subject: state.subject,
      htmlBody: state.bodyHtml,
      threadId: state.threadId ?? undefined,
      attachments: state.attachments.length > 0
        ? state.attachments.map((a) => ({
            filename: a.filename,
            mimeType: a.mimeType,
            content: a.content,
          }))
        : undefined,
    });

    if (state.draftId) {
      await updateDraftAction(accountId, state.draftId, raw, state.threadId ?? undefined);
    } else {
      const result = await createDraftAction(accountId, raw, state.threadId ?? undefined);
      if (isStillOpen(state) && result.data && typeof result.data === "object" && "draftId" in result.data) {
        state.setDraftId((result.data as { draftId: string }).draftId);
      }
    }

    if (isStillOpen(state)) state.setLastSavedAt(Date.now());
  } catch (err) {
    console.error("Failed to auto-save draft:", err);
  } finally {
    if (isStillOpen(state)) state.setIsSaving(false);
  }
}

async function saveDraft(): Promise<void> {
  debounceTimer = null;
  // Capture the accountId at save time to avoid mismatch if user switches accounts during debounce
  await saveSnapshot(useComposerStore.getState(), currentAccountId);
}

/** Saves now what is waiting to be saved. */
export async function flushDraft(): Promise<void> {
  if (!debounceTimer) return;
  clearTimeout(debounceTimer);
  await saveDraft();
}

function scheduleSave(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(saveDraft, DEBOUNCE_MS);
}

/**
 * Start watching composerStore changes and auto-saving drafts.
 */
export function startAutoSave(accountId: string): void {
  stopAutoSave();
  currentAccountId = accountId;

  // Subscribe to store changes — trigger debounced save on any field change
  unsubscribe = useComposerStore.subscribe(
    (state, prevState) => {
      if (!state.isOpen) {
        // Closed without being sent or thrown away (those stop the
        // auto-save first): the last words written are saved too.
        if (prevState.isOpen && debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
          void saveSnapshot(prevState, currentAccountId);
        }
        return;
      }

      // The composer was given another message while one was open. What had
      // been written in the one before, and not saved yet, is saved as a
      // draft now: it is no longer on screen. The new message has not been
      // touched yet, and is not saved for having been opened.
      if (prevState.isOpen && state.openCount !== prevState.openCount) {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
          void saveSnapshot(prevState, currentAccountId);
        }
        return;
      }

      // Only save when content-relevant fields change
      if (
        state.bodyHtml !== prevState.bodyHtml ||
        state.subject !== prevState.subject ||
        state.to !== prevState.to ||
        state.cc !== prevState.cc ||
        state.bcc !== prevState.bcc ||
        state.attachments !== prevState.attachments
      ) {
        scheduleSave();
      }
    },
  );
}

/**
 * Stop auto-saving and clean up.
 */
export function stopAutoSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  currentAccountId = null;
}
