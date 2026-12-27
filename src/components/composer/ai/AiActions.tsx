import { useState } from "react";
import { ChevronDown, ChevronLeft } from "lucide-react";
import type { RewriteAction } from "@/services/ai/inlineWriting";
import { COMMON_TRANSLATION_TARGETS, languageName } from "@/services/ai/languageNames";

/** The ways to rewrite a text, in the order they are offered. */
export const REWRITE_ACTIONS: ReadonlyArray<{ action: Exclude<RewriteAction, "custom">; label: string; hint: string }> = [
  { action: "improve", label: "Migliora", hint: "Più chiaro e scorrevole, stesso senso" },
  { action: "shorten", label: "Accorcia", hint: "Più breve e diretto" },
  { action: "formal", label: "Più formale", hint: "Tono più formale" },
  { action: "friendly", label: "Più cordiale", hint: "Tono più caldo" },
  { action: "proofread", label: "Correggi", hint: "Solo errori di ortografia, grammatica e punteggiatura" },
];

function capitalized(text: string): string {
  return text.charAt(0).toLocaleUpperCase("it") + text.slice(1);
}

/** Keeps the editor's selection and focus when a button is pressed with the mouse. */
function keepSelection(event: React.MouseEvent) {
  event.preventDefault();
}

const BUTTON =
  "px-1.5 py-0.5 text-xs rounded text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors disabled:opacity-50 whitespace-nowrap";

interface AiActionButtonsProps {
  onRewrite: (action: Exclude<RewriteAction, "custom">) => void;
  onTranslate: (lang: string) => void;
  /** Shown as "Chiedi…" when given. */
  onAsk?: () => void;
  /** Called when the buttons change size (the languages open or close). */
  onLayout?: () => void;
}

/** Migliora · Accorcia · Più formale · Più cordiale · Correggi · Traduci ▾ (· Chiedi…) */
export function AiActionButtons({ onRewrite, onTranslate, onAsk, onLayout }: AiActionButtonsProps) {
  const [languagesOpen, setLanguagesOpen] = useState(false);

  const showLanguages = (open: boolean) => {
    setLanguagesOpen(open);
    onLayout?.();
  };

  if (languagesOpen) {
    return (
      <div className="flex items-center gap-0.5 flex-wrap" role="group" aria-label="Traduci in">
        <button
          type="button"
          onMouseDown={keepSelection}
          onClick={() => showLanguages(false)}
          className={BUTTON}
          title="Torna alle azioni"
          aria-label="Torna alle azioni"
        >
          <ChevronLeft size={12} />
        </button>
        <span className="text-xs text-text-tertiary px-1">Traduci in</span>
        {COMMON_TRANSLATION_TARGETS.map((lang) => (
          <button
            key={lang}
            type="button"
            onMouseDown={keepSelection}
            onClick={() => {
              setLanguagesOpen(false);
              onTranslate(lang);
            }}
            className={BUTTON}
          >
            {capitalized(languageName(lang))}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-0.5 flex-wrap" role="group" aria-label="Azioni AI sul testo">
      {REWRITE_ACTIONS.map(({ action, label, hint }) => (
        <button
          key={action}
          type="button"
          onMouseDown={keepSelection}
          onClick={() => onRewrite(action)}
          title={hint}
          className={BUTTON}
        >
          {label}
        </button>
      ))}
      <button
        type="button"
        onMouseDown={keepSelection}
        onClick={() => showLanguages(true)}
        title="Traduci in un'altra lingua"
        className={`${BUTTON} inline-flex items-center gap-0.5`}
      >
        Traduci <ChevronDown size={11} />
      </button>
      {onAsk && (
        <button
          type="button"
          onMouseDown={keepSelection}
          onClick={onAsk}
          title="Scrivi tu come cambiarlo"
          className={BUTTON}
        >
          Chiedi…
        </button>
      )}
    </div>
  );
}

interface AiPromptInputProps {
  placeholder: string;
  submitLabel: string;
  /** An empty prompt can be sent (a reply can be written from the conversation alone). */
  allowEmpty?: boolean;
  autoFocus?: boolean;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}

/**
 * A one-line prompt: Enter sends it, Escape closes it and nothing else.
 * Ctrl+Enter sends it too, and goes no further: under a conversation the
 * same keys send the reply, which here would leave empty.
 */
export function AiPromptInput({ placeholder, submitLabel, allowEmpty, autoFocus, onSubmit, onCancel }: AiPromptInputProps) {
  const [text, setText] = useState("");
  const canSubmit = allowEmpty || text.trim().length > 0;
  const submit = () => {
    if (canSubmit) onSubmit(text.trim());
  };

  return (
    <form
      // As wide as the field and its button at least: in a narrow row it goes to a new line instead of sliding under what follows.
      className="flex items-center gap-1.5 flex-1 min-w-[15rem]"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <input
        type="text"
        value={text}
        autoFocus={autoFocus}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // Only this row closes: the composer and the reply box stay open.
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            event.stopPropagation();
            submit();
          }
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="flex-1 min-w-[10rem] px-2 py-1 text-xs bg-bg-tertiary border border-border-primary rounded outline-none focus:border-accent text-text-primary placeholder:text-text-tertiary"
      />
      <button
        type="submit"
        disabled={!canSubmit}
        className="px-2 py-1 text-xs bg-accent text-white rounded hover:bg-accent-hover transition-colors disabled:opacity-50 whitespace-nowrap"
      >
        {submitLabel}
      </button>
    </form>
  );
}
