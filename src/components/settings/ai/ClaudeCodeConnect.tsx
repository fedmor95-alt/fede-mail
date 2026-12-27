import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/Button";
import { CLAUDE_CODE_URL, readClaudeCodeStatus, signInWithClaudeCode, type ClaudeCodeStatus } from "@/services/ai/claudeCode";
import { AiError } from "@/services/ai/errors";
import { clearAiCooldowns } from "@/services/ai/router";
import { createAiAccount } from "@/services/db/aiAccounts";
import { AiAccountForm } from "./AiAccountForm";
import { getAiAccountKind, type AiAccountFormProps, type AiAccountRowProps } from "./accountKinds";

type Phase = "checking" | "ready" | "browser" | "saving";

function planName(plan: string | null): string {
  return plan ? ` (piano ${plan.charAt(0).toUpperCase()}${plan.slice(1)})` : "";
}

/** Under a Claude plan in the list: the way back in when it stops working. */
export function ClaudeCodeRow({ failed, onEdit }: AiAccountRowProps) {
  if (!failed) return null;
  return (
    <button type="button" onClick={onEdit} className="text-xs text-accent hover:underline">
      Accedi con Claude
    </button>
  );
}

/**
 * Adds a Claude plan, or signs in again. The sign-in is Claude Code's own, in
 * the system browser: this form only starts it and waits.
 */
export function ClaudeCodeConnect({ account, onSaved, onCancel }: AiAccountFormProps) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [status, setStatus] = useState<ClaudeCodeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const def = getAiAccountKind("claude_code");

  const look = useCallback(async () => {
    setPhase("checking");
    setError(null);
    let found: ClaudeCodeStatus | null = null;
    try {
      found = await readClaudeCodeStatus();
    } catch {
      if (mounted.current) setError("Non sono riuscito a controllare Claude Code. Riprova.");
    }
    if (!mounted.current) return;
    setStatus(found);
    setPhase("ready");
  }, []);

  // Leaving the form gives up a sign-in that is still waiting for the browser.
  useEffect(() => {
    mounted.current = true;
    void look();
    return () => {
      mounted.current = false;
      attempt.current?.abort();
    };
  }, [look]);

  const signIn = async () => {
    const controller = new AbortController();
    attempt.current = controller;
    setPhase("browser");
    setError(null);
    try {
      await signInWithClaudeCode(controller.signal);
    } catch (err) {
      if (!mounted.current) return;
      setPhase("ready");
      if (err instanceof AiError && err.code === "ABORTED") return;
      setError(
        err instanceof AiError && err.code === "TIMEOUT"
          ? "È passato troppo tempo senza completare l'accesso. Riprova."
          : "L'accesso non è riuscito. Riprova.",
      );
      return;
    }
    // The line stops leaving the account alone.
    clearAiCooldowns();
    if (!mounted.current) return;
    if (account) {
      onSaved({ id: account.id, kind: account.kind });
      return;
    }
    setPhase("saving");
    try {
      const label = def?.defaults.label ?? "Claude";
      const created = await createAiAccount({ kind: "claude_code", label, baseUrl: null, secret: null });
      if (mounted.current) onSaved({ id: created.id, kind: created.kind });
    } catch {
      if (!mounted.current) return;
      await look();
      setError("Accesso riuscito, ma non sono riuscito a salvare l'account. Riprova.");
    }
  };

  if (phase === "checking" || phase === "saving") {
    return (
      <p className="text-sm text-text-secondary" role="status">
        {phase === "checking" ? "Controllo Claude Code..." : "Salvataggio..."}
      </p>
    );
  }

  if (phase === "browser") {
    return (
      <div className="space-y-3">
        <p className="text-sm text-text-primary" role="status">
          Completa l'accesso nel browser che si apre.
        </p>
        <p className="text-xs text-text-tertiary">Quando hai finito torna qui: l'account si collega da solo.</p>
        <div className="flex justify-end">
          <Button onClick={() => attempt.current?.abort()}>Annulla</Button>
        </div>
      </div>
    );
  }

  const problem = error && (
    <p className="text-xs text-danger" role="alert">
      {error}
    </p>
  );

  if (status?.signedIn && def) {
    return (
      <div className="space-y-3">
        <p className="text-xs text-text-secondary">
          Claude Code è collegato al tuo abbonamento{planName(status.plan)}: non serve altro.
        </p>
        {problem}
        <AiAccountForm def={def} account={account} onSaved={onSaved} onCancel={onCancel} />
      </div>
    );
  }

  const missing = status !== null && !status.installed;
  return (
    <div className="space-y-3">
      <p className="text-sm text-text-primary">
        {missing
          ? "Per usare il tuo abbonamento serve Claude Code, il programma di Anthropic, su questo computer."
          : "Usa il tuo abbonamento Claude, senza chiave API."}
      </p>
      <ul className="text-xs text-text-secondary space-y-1 list-disc pl-4">
        <li>Ad Anthropic arriva il testo delle email su cui chiedi all'AI di lavorare.</li>
        <li>L'uso conta sui limiti del tuo piano, gli stessi di Claude Code.</li>
        <li>L'accesso lo fa e lo conserva Claude Code: vale anche per lui.</li>
      </ul>
      {problem}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Annulla</Button>
        {missing && <Button onClick={() => void openUrl(CLAUDE_CODE_URL).catch(() => {})}>Scarica Claude Code</Button>}
        {missing || status === null ? (
          <Button variant="primary" onClick={() => void look()}>
            Controlla di nuovo
          </Button>
        ) : (
          <Button variant="primary" onClick={() => void signIn()}>
            Accedi con Claude
          </Button>
        )}
      </div>
    </div>
  );
}
