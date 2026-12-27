export const AI_MARK_TOOLTIP = "Generato dall'AI: può contenere errori";

/**
 * The small mark that goes next to anything a model wrote. `label` says what
 * was written, where "AI" alone could be taken for something else.
 */
export function AiMark({ className = "", label = "AI" }: { className?: string; label?: string }) {
  return (
    <span
      title={AI_MARK_TOOLTIP}
      aria-label={label === "AI" ? AI_MARK_TOOLTIP : `${label}. ${AI_MARK_TOOLTIP}`}
      className={`inline-flex items-center gap-0.5 text-[0.6875rem] font-medium text-accent shrink-0 cursor-help ${className}`}
    >
      <span aria-hidden="true">✦</span> {label}
    </span>
  );
}
