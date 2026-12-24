import { AiMark } from "@/components/ui/AiMark";
import { useTranslationUsable } from "@/hooks/translationShared";
import type { DbMessage } from "@/services/db/messages";
import { translationStateKey, useTranslationStore } from "@/stores/translationStore";

/** "Re:", "Fwd:", "I:", "R:" and the like, however many, in front of a subject. */
const REPLY_PREFIXES = /^(?:\s*(?:re|r|fwd?|fw|i|inoltr\w*|tr|wg|aw|sv)\s*:\s*)+/i;

function bare(subject: string | null | undefined): string {
  return (subject ?? "").replace(REPLY_PREFIXES, "").trim().toLowerCase();
}

/**
 * The title of a conversation. While one of its messages is shown translated
 * (and has the conversation's subject), the title is that message's
 * translated subject, marked as written by AI; the original is in the
 * tooltip and comes back with "Mostra originale" on the message.
 */
export function ThreadSubjectText({ subject, messages }: { subject: string | null; messages: DbMessage[] }) {
  const usable = useTranslationUsable();
  const translated = useTranslationStore((s) => {
    if (!usable || !subject?.trim()) return null;
    const title = bare(subject);
    // The most recent message shown translated decides.
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message) continue;
      const state = s.byMessage[translationStateKey(message.account_id, message.id)];
      const text = state?.status === "done" && !state.showOriginal ? state.result?.subject?.trim() : undefined;
      if (!text || text === message.subject?.trim() || bare(message.subject) !== title) continue;
      // The title has no "Re:" of its own: the message's is dropped from the translation too.
      return REPLY_PREFIXES.test(subject) ? text : text.replace(REPLY_PREFIXES, "").trim() || text;
    }
    return null;
  });

  if (!translated) return <>{subject ?? "(Nessun oggetto)"}</>;
  return (
    <>
      <span title={`Oggetto originale: ${subject}`}>{translated}</span>
      <AiMark />
    </>
  );
}
