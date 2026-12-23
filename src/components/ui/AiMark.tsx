export const AI_MARK_TOOLTIP = "Generato dall'AI: può contenere errori";

/** The small mark that goes next to anything a model wrote. */
export function AiMark({ className = "" }: { className?: string }) {
  return (
    <span
      title={AI_MARK_TOOLTIP}
      aria-label={AI_MARK_TOOLTIP}
      className={`inline-flex items-center gap-0.5 text-[0.6875rem] font-medium text-accent shrink-0 cursor-help ${className}`}
    >
      <span aria-hidden="true">✦</span> AI
    </span>
  );
}
