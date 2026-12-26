import { X } from "lucide-react";
import type { Editor } from "@tiptap/core";
import { AiMark } from "@/components/ui/AiMark";
import { languageName } from "@/services/ai/languageNames";
import { AiActionButtons, AiPromptInput } from "./AiActions";
import { liveEditor } from "../liveEditor";
import type { AiWriting } from "./useAiWriting";

interface AiWritingRowProps {
  ai: AiWriting;
  editor: Editor | null;
}

/**
 * What goes above the editor: the offer to translate the reply and, when
 * asked for, the AI row. On an empty message the row is "Aiutami a
 * scrivere"; on a written one it holds the actions for the whole text.
 */
export function AiWritingRow({ ai, editor }: AiWritingRowProps) {
  if (!ai.available) return null;

  const close = () => {
    ai.closeRow();
    liveEditor(editor)?.commands.focus();
  };
  const replying = ai.replying;

  return (
    <>
      {ai.translateOffer && (
        <div className="flex items-center gap-1 px-3 py-1 border-b border-border-secondary bg-accent/5">
          <button
            type="button"
            onClick={ai.acceptTranslateOffer}
            className="text-xs text-accent hover:text-accent-hover hover:underline"
            title="Traduce solo il testo che hai scritto tu: il messaggio citato e la firma restano come sono"
          >
            <span aria-hidden="true">✦ </span>
            Traduci la risposta in {languageName(ai.translateOffer)}
          </button>
          <div className="flex-1" />
          <button
            type="button"
            onClick={ai.dismissTranslateOffer}
            className="p-0.5 text-text-tertiary hover:text-text-primary rounded"
            title="Non adesso"
            aria-label="Non proporre la traduzione"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {ai.rowOpen && (
        <div
          className="flex items-center gap-2 px-3 py-1.5 border-b border-border-secondary bg-accent/5 flex-wrap"
          data-testid="ai-writing-row"
          data-ai-writing-ui=""
        >
          <AiMark />
          {ai.hasOwnText ? (
            <>
              <AiActionButtons
                onRewrite={(action) => ai.run({ kind: "rewrite", action, scope: "own" })}
                onTranslate={(lang) => ai.run({ kind: "translate", lang, scope: "own" })}
              />
              <AiPromptInput
                key="change"
                placeholder="Come vuoi cambiarlo?"
                submitLabel="Applica"
                autoFocus
                onSubmit={(instruction) => ai.run({ kind: "rewrite", action: "custom", instruction, scope: "own" })}
                onCancel={close}
              />
            </>
          ) : (
            <AiPromptInput
              key="write"
              placeholder="Cosa vuoi dire?"
              submitLabel={replying ? "Scrivi la risposta" : "Scrivi"}
              // A reply can be written from the conversation alone.
              allowEmpty={replying}
              autoFocus
              onSubmit={(instructions) => ai.run({ kind: "write", instructions })}
              onCancel={close}
            />
          )}
          <button
            type="button"
            onClick={close}
            className="p-0.5 text-text-tertiary hover:text-text-primary rounded"
            title="Chiudi"
            aria-label="Chiudi la riga AI"
          >
            <X size={12} />
          </button>
        </div>
      )}
    </>
  );
}
