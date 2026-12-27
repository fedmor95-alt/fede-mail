import { useComposerDockStore } from "@/stores/composerDockStore";
import { useComposerStore, type ComposerState } from "@/stores/composerStore";

type ReplyOptions = NonNullable<Parameters<ComposerState["openComposer"]>[0]>;

const answers = (mode: string | undefined) => mode === "reply" || mode === "replyAll";

/**
 * Opens a reply or a forward. With the reply to the same message already
 * being written, what is written stays: "Rispondi" brings it back in sight,
 * and going from "Rispondi" to "Rispondi a tutti" changes only who gets it.
 */
export function openReply(opts: ReplyOptions): void {
  const state = useComposerStore.getState();
  const sameMessage =
    state.isOpen && state.threadId === opts.threadId && state.inReplyToMessageId === opts.inReplyToMessageId;
  if (!sameMessage || !(state.mode === opts.mode || (answers(state.mode) && answers(opts.mode)))) {
    state.openComposer(opts);
    return;
  }
  if (state.mode !== opts.mode) {
    const cc = opts.cc ?? [];
    useComposerStore.setState({
      mode: opts.mode,
      to: opts.to ?? [],
      cc,
      showCcBcc: cc.length > 0 || state.bcc.length > 0,
    });
  }
  useComposerDockStore.getState().dock?.element.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}
