import { useCallback, useRef } from "react";
import { useComposerDockStore } from "@/stores/composerDockStore";

/** Where, among the messages of a conversation, the composer writes the reply. */
export function ComposerSlot({ accountId, threadId }: { accountId: string; threadId: string }) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const place = useCallback(
    (element: HTMLDivElement | null) => {
      const { setDock, releaseDock } = useComposerDockStore.getState();
      if (element) setDock({ accountId, threadId, element });
      else if (elementRef.current) releaseDock(elementRef.current);
      elementRef.current = element;
    },
    [accountId, threadId],
  );
  return <div ref={place} data-testid="composer-slot" />;
}
