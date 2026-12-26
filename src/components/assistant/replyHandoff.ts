import { draftAsHtml } from "@/services/ai/draftHtml";
import type { DbMessage } from "@/services/db/messages";
import { useComposerStore } from "@/stores/composerStore";

/** Shown when a draft cannot be used because another message is being written. */
export const COMPOSER_BUSY = "Stai già scrivendo un messaggio: chiudilo o invialo, poi usa di nuovo la bozza.";

/**
 * Opens the reply to `message` with a draft written by the assistant as its
 * text, above the quoted original (`quoteHtml`), to be read and changed
 * before anything is sent. Returns null when it did, or the sentence that
 * says why not.
 *
 * A message already being written is never replaced: the composer loads the
 * body it is opened with in place of the one on screen, so what the user
 * wrote there would be lost. A reply being written in the box under the
 * conversation is another editor: it is left as it is.
 */
export function replyWithDraft(message: DbMessage, draft: string, quoteHtml: string): string | null {
  const composer = useComposerStore.getState();
  if (composer.isOpen) return COMPOSER_BUSY;
  const replyTo = message.reply_to ?? message.from_address;
  composer.openComposer({
    mode: "reply",
    to: replyTo ? [replyTo] : [],
    subject: `Re: ${message.subject ?? ""}`,
    bodyHtml: `${draftAsHtml(draft)}${quoteHtml}`,
    threadId: message.thread_id,
    threadAccountId: message.account_id,
    inReplyToMessageId: message.id,
  });
  return null;
}
