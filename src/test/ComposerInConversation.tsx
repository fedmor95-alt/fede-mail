import { Composer } from "@/components/composer/Composer";
import { ComposerSlot } from "@/components/composer/ComposerSlot";
import { isReplyTo } from "@/stores/composerDockStore";
import { useComposerStore } from "@/stores/composerStore";

/** The composer with the conversation being answered on screen, as the app shows a reply. */
export function ComposerInConversation() {
  const threadId = useComposerStore((s) => s.threadId);
  const accountId = useComposerStore((s) => s.threadAccountId);
  const open = useComposerStore((s) => isReplyTo(s, accountId ?? "", threadId ?? ""));
  return (
    <>
      {open && <ComposerSlot accountId={accountId ?? ""} threadId={threadId ?? ""} />}
      <Composer />
    </>
  );
}
