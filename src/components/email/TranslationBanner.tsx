import { useRef, useState } from "react";
import { Languages, MoreHorizontal, X } from "lucide-react";
import { AiMark } from "@/components/ui/AiMark";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/ContextMenu";
import { fromLanguage, languageName } from "@/services/ai/languageNames";
import type { TranslationPrefMode } from "@/services/ai/translation";
import type { TranslationBannerView } from "@/hooks/useMessageTranslation";
import { modelName } from "@/services/ai/types";

export interface TranslationBannerProps {
  view: TranslationBannerView;
  /** What the user chose for the language of this message. */
  pref: TranslationPrefMode;
  /** Languages offered under "Traduci in…". */
  otherTargets: string[];
  onTranslate: (targetLang?: string) => void;
  onCancel: () => void;
  onRetry: () => void;
  onToggleOriginal: () => void;
  onDismiss: () => void;
  onSetPref: (mode: TranslationPrefMode) => void;
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const LINK_BUTTON = "text-accent hover:text-accent-hover font-medium shrink-0";
const ICON_BUTTON = "p-0.5 rounded text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors shrink-0";

/** The strip above a message written in another language: offer, progress, result or error. */
export function TranslationBanner({
  view,
  pref,
  otherTargets,
  onTranslate,
  onCancel,
  onRetry,
  onToggleOriginal,
  onDismiss,
  onSetPref,
}: TranslationBannerProps) {
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  const sourceLang = view.kind === "offer" || view.kind === "done" ? view.sourceLang : null;

  const menuItems: ContextMenuItem[] = [
    ...(sourceLang
      ? [
          {
            id: "always",
            label: `Traduci sempre ${fromLanguage(sourceLang)}`,
            checked: pref === "always",
            action: () => onSetPref(pref === "always" ? "ask" : "always"),
          },
          {
            id: "never",
            label: `Non tradurre mai ${fromLanguage(sourceLang)}`,
            checked: pref === "never",
            action: () => onSetPref(pref === "never" ? "ask" : "never"),
          },
        ]
      : []),
    ...(otherTargets.length > 0
      ? [
          {
            id: "translate-into",
            label: "Traduci in…",
            children: otherTargets.map((lang) => ({
              id: `translate-into-${lang}`,
              label: capitalized(languageName(lang)),
              action: () => onTranslate(lang),
            })),
          },
        ]
      : []),
  ];

  const menuButton = menuItems.length > 0 && (
    <button
      ref={menuButtonRef}
      type="button"
      // The open menu closes on any press outside it: without this, pressing the button again would reopen it.
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => {
        const rect = menuButtonRef.current?.getBoundingClientRect();
        setMenuAt(menuAt ? null : { x: rect?.left ?? 0, y: (rect?.bottom ?? 0) + 4 });
      }}
      className={ICON_BUTTON}
      title="Altre opzioni di traduzione"
      aria-label="Altre opzioni di traduzione"
      aria-haspopup="menu"
    >
      <MoreHorizontal size={14} />
    </button>
  );

  const menu = menuAt && <ContextMenu items={menuItems} position={menuAt} onClose={() => setMenuAt(null)} />;

  if (view.kind === "translating") {
    const { progress } = view;
    return (
      <div
        role="status"
        className="flex items-center gap-2 px-3 py-2 mb-2 text-xs bg-bg-tertiary rounded-md border border-border-secondary"
      >
        <div className="w-3 h-3 border-2 border-accent/30 border-t-accent rounded-full animate-spin shrink-0" />
        <span className="text-text-secondary">
          Traduzione in corso…
          {progress && progress.total > 1 && ` ${Math.min(progress.done + 1, progress.total)} di ${progress.total}`}
        </span>
        <button type="button" onClick={onCancel} className={LINK_BUTTON}>
          Annulla
        </button>
      </div>
    );
  }

  if (view.kind === "error") {
    return (
      <div
        role="alert"
        className="flex items-center gap-2 px-3 py-2 mb-2 text-xs bg-bg-tertiary rounded-md border border-border-secondary"
      >
        <Languages size={14} className="text-text-tertiary shrink-0" />
        <span className="text-text-secondary min-w-0">{view.message}</span>
        <button type="button" onClick={onRetry} className={LINK_BUTTON}>
          Riprova
        </button>
        <span className="flex-1" />
        <button type="button" onClick={onDismiss} className={ICON_BUTTON} title="Chiudi" aria-label="Chiudi">
          <X size={14} />
        </button>
      </div>
    );
  }

  if (view.kind === "silenced") {
    return (
      <div
        role="status"
        className="flex items-center gap-2 px-3 py-2 mb-2 text-xs bg-bg-tertiary rounded-md border border-border-secondary"
      >
        <Languages size={14} className="text-text-tertiary shrink-0" />
        <span className="text-text-secondary min-w-0">
          Non ti proporrò più di tradurre {fromLanguage(view.sourceLang)}.
        </span>
        <button type="button" onClick={() => onSetPref("ask")} className={LINK_BUTTON}>
          Annulla
        </button>
        <span className="flex-1" />
        <button type="button" onClick={onDismiss} className={ICON_BUTTON} title="Chiudi" aria-label="Chiudi">
          <X size={14} />
        </button>
      </div>
    );
  }

  if (view.kind === "done") {
    const from = view.sourceLang ? ` ${fromLanguage(view.sourceLang)}` : "";
    const into = !view.sourceLang || !view.targetIsDefault ? ` in ${languageName(view.targetLang)}` : "";
    const servedBy = view.servedBy ? `Tradotto con ${view.servedBy.label} · ${modelName(view.servedBy.model)}` : undefined;
    return (
      <div className="px-3 py-2 mb-2 text-xs bg-accent/5 rounded-md border border-accent/20">
        <div className="flex items-center gap-2">
          <Languages size={14} className="text-accent shrink-0" />
          <span
            className="text-text-secondary inline-flex items-center gap-1 min-w-0"
            title={view.showingOriginal ? undefined : servedBy}
          >
            {view.showingOriginal ? (
              // The text on screen is the sender's own: it is not marked as written by AI.
              <span className="truncate">Testo originale</span>
            ) : (
              <>
                <span className="truncate">
                  Tradotto{from}
                  {into}
                </span>
                <span aria-hidden="true">·</span>
                <AiMark />
              </>
            )}
          </span>
          <button type="button" onClick={onToggleOriginal} className={LINK_BUTTON}>
            {view.showingOriginal ? "Mostra traduzione" : "Mostra originale"}
          </button>
          <span className="flex-1" />
          {menuButton}
        </div>
        {view.subject && !view.showingOriginal && (
          <div className="mt-1 text-text-secondary">
            <span className="text-text-tertiary">Oggetto:</span> {view.subject}
          </div>
        )}
        {view.untranslated > 0 && !view.showingOriginal && (
          <div className="mt-1 flex items-center gap-2 text-text-tertiary">
            <span>
              {view.stopped
                ? `Traduzione interrotta: alcune parti sono rimaste nella lingua originale. ${view.stopped}`
                : "Alcune parti sono rimaste nella lingua originale."}
            </span>
            <button type="button" onClick={onRetry} className={LINK_BUTTON}>
              Riprova
            </button>
          </div>
        )}
        {menu}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 px-3 py-2 mb-2 text-xs bg-bg-tertiary rounded-md border border-border-secondary">
      <Languages size={14} className="text-text-tertiary shrink-0" />
      <span className="text-text-secondary min-w-0">
        Questo messaggio sembra in {view.sourceLang ? languageName(view.sourceLang) : "un'altra lingua"}.
      </span>
      <button type="button" onClick={() => onTranslate(view.targetLang)} className={LINK_BUTTON}>
        Traduci in {languageName(view.targetLang)}
      </button>
      <span className="flex-1" />
      {menuButton}
      <button
        type="button"
        onClick={onDismiss}
        className={ICON_BUTTON}
        title="Chiudi (per questo messaggio)"
        aria-label="Chiudi"
      >
        <X size={14} />
      </button>
      {menu}
    </div>
  );
}
