import { useEffect } from "react";
import { fallbackNoticeText, useAiStatusStore } from "@/stores/aiStatusStore";
import { ChatGptPlanNotice } from "./ChatGptPlanNotice";

const VISIBLE_MS = 7000;

/** Says, briefly, that a different model answered because the first was unavailable. */
function FallbackNotice() {
  const notice = useAiStatusStore((s) => s.notice);
  const dismiss = useAiStatusStore((s) => s.dismissNotice);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(dismiss, VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [notice, dismiss]);

  if (!notice) return null;

  return (
    <button
      type="button"
      role="status"
      onClick={dismiss}
      title="Chiudi"
      className="fixed bottom-16 left-1/2 -translate-x-1/2 z-50 max-w-[90vw] truncate glass-panel rounded-full px-3 py-1 text-xs text-text-secondary shadow-md"
    >
      <span className="text-accent mr-1.5" aria-hidden="true">✦</span>
      {fallbackNoticeText(notice)}
    </button>
  );
}

/**
 * The notices about the AI that any window may have to show: who answered
 * in place of the first choice, and a ChatGPT plan that cannot be used.
 */
export function AiFallbackNotice() {
  return (
    <>
      <FallbackNotice />
      <ChatGptPlanNotice />
    </>
  );
}
