import { useEffect } from "react";
import { fallbackNoticeText, useAiStatusStore } from "@/stores/aiStatusStore";
import { ChatGptPlanNotice } from "./ChatGptPlanNotice";

const VISIBLE_MS = 7000;

/**
 * Says, briefly, that a different model answered because the first was
 * unavailable. A line of its own at the foot of the window, which makes room
 * for it: floating over the page it would cover the buttons of whatever is
 * there (the reply box, usually). Its parent is the window's column.
 */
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
      className="relative z-50 mt-auto shrink-0 w-full h-4 leading-[0.9375rem] truncate px-3 text-center text-[0.6875rem] text-text-secondary bg-bg-secondary border-t border-border-secondary"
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
