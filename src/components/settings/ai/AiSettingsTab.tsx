import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { useAiFeature } from "@/hooks/useAiFeature";
import { onAiConfigChanged } from "@/services/ai/configEvents";
import { aiErrorMessage } from "@/services/ai/errors";
import { readLine, writeLine, type AiLineStep } from "@/services/ai/line";
import {
  getBackgroundBudget,
  getLineStatus,
  onAiCooldownsChanged,
  setBackgroundDailyCap,
  type AiLineStepStatus,
} from "@/services/ai/router";
import type { AiAccountInfo, AiTier } from "@/services/ai/types";
import { listAiAccountInfos } from "@/services/db/aiAccounts";
import { useAccountStore } from "@/stores/accountStore";
import { Section } from "../SettingsControls";
import { AiAccountsSection } from "./AiAccountsSection";
import { AiFeatureToggles } from "./AiFeatureToggles";
import { AiLineEditor } from "./AiLineEditor";
import { TranslationSettings } from "./TranslationSettings";

type Lines = Record<AiTier, AiLineStep[]>;

/** The AI tab of the settings: accounts, the two fallback lines and the feature switches. */
export function AiSettingsTab() {
  // Without their secrets: the keys never sit in this page's state.
  const [accounts, setAccounts] = useState<AiAccountInfo[] | null>(null);
  const [lines, setLines] = useState<Lines>({ interactive: [], background: [] });
  const [status, setStatus] = useState<Record<AiTier, AiLineStepStatus[]>>({ interactive: [], background: [] });
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const reload = useCallback(async () => {
    try {
      const [list, interactive, background, interactiveStatus, backgroundStatus] = await Promise.all([
        listAiAccountInfos(),
        readLine("interactive"),
        readLine("background"),
        getLineStatus("interactive"),
        getLineStatus("background"),
      ]);
      if (!mounted.current) return;
      setAccounts(list);
      setLines({ interactive, background });
      setStatus({ interactive: interactiveStatus, background: backgroundStatus });
    } catch {
      if (mounted.current) setError("Non sono riuscito a leggere le impostazioni AI.");
    }
  }, []);

  /** Only which steps are paused: that changes by itself, while nothing is being edited. */
  const refreshStatus = useCallback(async () => {
    try {
      const [interactive, background] = await Promise.all([getLineStatus("interactive"), getLineStatus("background")]);
      if (mounted.current) setStatus({ interactive, background });
    } catch {
      // what is on screen stays until the next reload
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void reload();
    // Accounts and lines also change from elsewhere (another section, a sign-in that completes).
    const stopConfig = onAiConfigChanged(() => void reload());
    // A request made while this page is open can pause an account, or bring one back.
    const stopCooldowns = onAiCooldownsChanged(() => void refreshStatus());
    return () => {
      mounted.current = false;
      stopConfig();
      stopCooldowns();
    };
  }, [reload, refreshStatus]);

  // A pause ends without any event: look again when the nearest one is over.
  useEffect(() => {
    const now = Date.now();
    const ends = [...status.interactive, ...status.background]
      .map((step) => step.cooldown?.until ?? 0)
      .filter((until) => until > now);
    if (ends.length === 0) return;
    const timer = setTimeout(() => void refreshStatus(), Math.min(...ends) - now + 50);
    return () => clearTimeout(timer);
  }, [status, refreshStatus]);

  const saveLine = async (tier: AiTier, steps: AiLineStep[]) => {
    setLines((prev) => ({ ...prev, [tier]: steps }));
    setError(null);
    try {
      await writeLine(tier, steps);
    } catch {
      setError("Non sono riuscito a salvare. Riprova.");
      void reload();
    }
  };

  if (!accounts) {
    return error ? <p className="text-xs text-danger">{error}</p> : null;
  }

  return (
    <>
      <Section title="Account AI">
        <AiAccountsSection accounts={accounts} onChanged={() => void reload()} />
      </Section>

      <Section title="Linea di fallback">
        <p className="text-xs text-text-tertiary">
          Per quello che chiedi tu e per quello che ti serve mentre leggi: riassunti, risposte rapide, traduzioni, aiuto a scrivere. Si prova il primo; se non risponde si passa al successivo.
        </p>
        <AiLineEditor
          tier="interactive"
          accounts={accounts}
          steps={lines.interactive}
          status={status.interactive}
          onChange={(steps) => void saveLine("interactive", steps)}
        />
      </Section>

      <Section title="Lavori automatici">
        <p className="text-xs text-text-tertiary">
          Riassunti nell'elenco, Prioritarie, categorie, etichette smart, bozze di risposta già pronte e lo studio del tuo stile di scrittura lavorano da soli, e usano solo gli account messi qui. Conviene un modello economico.
        </p>
        <AiLineEditor
          tier="background"
          accounts={accounts}
          steps={lines.background}
          status={status.background}
          onChange={(steps) => void saveLine("background", steps)}
        />
        {accounts.length > 0 && <BackgroundCapRow />}
      </Section>

      {error && <p className="text-xs text-danger">{error}</p>}

      <Section title="Funzioni">
        <AiFeatureToggles />
        <WritingStyleRow />
        <TranslationSettings />
      </Section>
    </>
  );
}

/** How many automatic jobs may run in a day, with today's count. */
function BackgroundCapRow() {
  const [cap, setCap] = useState("");
  const [used, setUsed] = useState<number | null>(null);
  const [saved, setSaved] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let current = true;
    getBackgroundBudget()
      .then((budget) => {
        if (!current) return;
        setCap(String(budget.cap));
        setSaved(budget.cap);
        setUsed(budget.used);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);

  const save = async () => {
    const value = Math.floor(Number(cap));
    if (cap.trim() === "" || !Number.isFinite(value) || value < 0) {
      setCap(saved === null ? "" : String(saved));
      setOutcome({ ok: false, text: "Scrivi un numero, da 0 in su." });
      return;
    }
    setCap(String(value));
    if (value === saved) {
      setOutcome(null);
      return;
    }
    try {
      await setBackgroundDailyCap(value);
      setSaved(value);
      setOutcome({ ok: true, text: "Limite salvato." });
    } catch {
      setCap(saved === null ? "" : String(saved));
      setOutcome({ ok: false, text: "Non sono riuscito a salvare il limite. Riprova." });
    }
  };

  return (
    <div className="flex items-center justify-between">
      <div>
        <label htmlFor="ai-background-cap" className="text-sm text-text-secondary">
          Limite al giorno
        </label>
        <p className="text-xs text-text-tertiary mt-0.5">
          Quante volte al massimo, ogni giorno, l'AI può lavorare senza che tu lo chieda. Contano anche i riassunti, le risposte rapide e le traduzioni che partono da soli quando apri un messaggio.{used !== null ? ` Oggi: ${used}.` : ""}
        </p>
        {saved === 0 && <p className="text-xs text-warning mt-0.5">Con 0 l'AI lavora solo quando lo chiedi tu.</p>}
        {outcome && (
          <p role="status" className={`text-xs mt-0.5 ${outcome.ok ? "text-success" : "text-danger"}`}>
            {outcome.text}
          </p>
        )}
      </div>
      <input
        id="ai-background-cap"
        type="number"
        min={0}
        step={50}
        value={cap}
        onChange={(e) => setCap(e.target.value)}
        onBlur={() => void save()}
        className="w-24 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
      />
    </div>
  );
}

/** Lets the user have their writing style worked out again from recent sent mail. */
function WritingStyleRow() {
  const usable = useAiFeature("writing_style");
  const activeId = useAccountStore((s) => s.accounts.find((a) => a.isActive)?.id);
  const [state, setState] = useState<"idle" | "running" | "done">("idle");
  const [error, setError] = useState<string | null>(null);

  if (!usable || !activeId) return null;

  const run = async () => {
    setState("running");
    setError(null);
    try {
      const { refreshWritingStyle } = await import("@/services/ai/writingStyleService");
      if ((await refreshWritingStyle(activeId)) === null) {
        setError("Servono almeno tre email inviate per ricavarlo.");
        setState("idle");
        return;
      }
      setState("done");
    } catch (err) {
      setError(aiErrorMessage(err));
      setState("idle");
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between">
        <div>
          <span className="text-sm text-text-secondary">Il tuo stile di scrittura</span>
          <p className="text-xs text-text-tertiary mt-0.5">Lo ricava di nuovo dalle email che hai inviato di recente.</p>
        </div>
        <Button
          size="md"
          onClick={() => void run()}
          disabled={state === "running"}
          className="bg-bg-tertiary text-text-primary border border-border-primary shrink-0 ml-4"
        >
          {state === "running" ? "Analisi in corso..." : state === "done" ? "Fatto" : "Rianalizza"}
        </Button>
      </div>
      {error && <p className="text-xs text-danger mt-1">{error}</p>}
    </div>
  );
}
