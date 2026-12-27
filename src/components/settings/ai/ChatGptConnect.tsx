import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { openChatGptUsage } from "@/components/ui/ChatGptPlanNotice";
import { Modal } from "@/components/ui/Modal";
import {
  ChatGptSignInError,
  markChatGptWelcomed,
  signInWithChatGpt,
  signOutChatGpt,
} from "@/services/ai/chatgpt/auth";
import { isChatGptConnected, readRegistration } from "@/services/ai/chatgpt/credentials";
import {
  clearChatGptPlanPause,
  getChatGptPlanPause,
  onChatGptPlanPauseChanged,
  type ChatGptPlanPause,
} from "@/services/ai/chatgpt/pause";
import { clearAiCooldowns } from "@/services/ai/router";
import type { AiAccountInfo } from "@/services/ai/types";
import type { AiAccountFormProps, AiAccountRowProps } from "./accountKinds";

/** What is left to do when OpenAI did not confirm the end of the session (the tokens are gone from here either way). */
const NOT_CONFIRMED =
  "ChatGPT non ha confermato: per sicurezza togli Velo Fedmor dalle app collegate, nelle impostazioni di ChatGPT.";
export const DISCONNECTED_NOT_CONFIRMED = `Disconnesso da questo computer. ${NOT_CONFIRMED}`;
export const DELETED_NOT_CONFIRMED = `Account eliminato. ${NOT_CONFIRMED}`;

/** Ends the session at OpenAI before the account is deleted; the sentence to show when that was not confirmed, or null. */
export async function disconnectBeforeDelete(account: AiAccountInfo): Promise<string | null> {
  if (!account.hasSecret) return null;
  try {
    const { revoked } = await signOutChatGpt(account.id);
    return revoked ? null : DELETED_NOT_CONFIRMED;
  } catch {
    return DELETED_NOT_CONFIRMED;
  }
}

function isConnected(account: AiAccountInfo | null): account is AiAccountInfo {
  return isChatGptConnected(account);
}

/** The pause the account's plan is in, kept current: it changes when one begins, is lifted, or runs out. */
function usePlanPause(accountId: string): ChatGptPlanPause | null {
  const pause = useSyncExternalStore(onChatGptPlanPauseChanged, () => getChatGptPlanPause(accountId));
  const [, setExpired] = useState(0);
  useEffect(() => {
    if (!pause) return;
    // Nothing announces a pause that simply runs out.
    const timer = setTimeout(() => setExpired((n) => n + 1), Math.max(0, pause.until - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [pause]);
  return pause;
}

/** The compact message for a plan that is being left alone: what happened and what to do about it. */
function PlanPaused({ accountId, pause }: { accountId: string; pause: ChatGptPlanPause }) {
  const usedUp = pause.reason === "usage_limit";
  const retry = () => {
    clearChatGptPlanPause(accountId);
    // The line too stops leaving the account alone.
    clearAiCooldowns();
  };
  return (
    <div role="group" aria-label="Piano ChatGPT in pausa" className="rounded-md bg-bg-tertiary px-2.5 py-2 space-y-1.5">
      <p className="text-xs font-medium text-text-primary">
        {usedUp ? "Limite di utilizzo raggiunto" : "Il piano ChatGPT non si può usare"}
      </p>
      <p className="text-xs text-text-secondary">
        {pause.message} Per qualche minuto le richieste non partono con questo account; poi riprovo.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {usedUp && (
          <Button size="xs" variant="primary" onClick={openChatGptUsage}>
            Gestisci utilizzo
          </Button>
        )}
        <Button size="xs" onClick={retry} className="bg-bg-primary text-text-primary border border-border-primary">
          Riprova ora
        </Button>
      </div>
    </div>
  );
}

/** What the user should know before the browser opens. */
function BeforeSignIn() {
  return (
    <ul className="text-xs text-text-secondary space-y-1 list-disc pl-4">
      <li>A OpenAI arriva il testo delle email su cui chiedi all'AI di lavorare.</li>
      <li>L'uso conta sul tuo piano ChatGPT.</li>
      <li>L'accesso resta salvato solo su questo computer, cifrato.</li>
    </ul>
  );
}

/** "Using your ChatGPT plan", the link to the usage page and the way out. */
function PlanControls({ account }: { account: AiAccountInfo }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const pause = usePlanPause(account.id);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const disconnect = async () => {
    setBusy(true);
    setNotice(null);
    let message: string | null = null;
    try {
      const { revoked } = await signOutChatGpt(account.id);
      if (!revoked) message = DISCONNECTED_NOT_CONFIRMED;
    } catch {
      message = "Non sono riuscito a disconnettere l'account. Riprova.";
    }
    if (!mounted.current) return;
    setBusy(false);
    setNotice(message);
  };

  if (!isConnected(account)) {
    // Still shown after a disconnect, for what there is to say about it.
    return notice ? <p className="text-xs text-warning">{notice}</p> : null;
  }

  return (
    <div className="space-y-1">
      {pause && <PlanPaused accountId={account.id} pause={pause} />}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-xs text-text-secondary">Usa il piano ChatGPT</span>
        {/* With the limit reached, the way to the usage page is the button of the message above. */}
        {pause?.reason !== "usage_limit" && (
          <button
            type="button"
            onClick={openChatGptUsage}
            className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
          >
            Gestisci utilizzo
            <ExternalLink size={11} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={() => void disconnect()}
          disabled={busy}
          className="text-xs text-text-tertiary hover:text-text-primary hover:underline disabled:opacity-50"
        >
          {busy ? "Disconnessione..." : "Disconnetti"}
        </button>
      </div>
      {notice && <p className="text-xs text-warning">{notice}</p>}
    </div>
  );
}

/** Under a ChatGPT account in the list: how it is paid for, and the confirmation shown once after the first sign-in. */
export function ChatGptAccountRow({ account, onEdit }: AiAccountRowProps) {
  const registration = readRegistration(account.meta);
  const [dismissed, setDismissed] = useState(false);
  const connected = isConnected(account);
  const welcome = () => {
    setDismissed(true);
    void markChatGptWelcomed(account.id).catch(() => {});
  };

  return (
    <div className="space-y-1.5">
      {!connected && (
        <div key="signed-out" className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-xs text-text-tertiary">Accesso non attivo.</span>
          <button type="button" onClick={onEdit} className="text-xs text-accent hover:underline">
            Accedi di nuovo
          </button>
        </div>
      )}
      {/* Once, after the first sign-in; closing it any way counts as read. */}
      <Modal
        key="welcome"
        isOpen={connected && !registration?.welcomed && !dismissed}
        onClose={welcome}
        title="ChatGPT"
        width="w-80"
      >
        <div className="px-4 py-3 space-y-2">
          <p className="text-sm font-medium text-text-primary">Stai usando il tuo piano ChatGPT</p>
          <p className="text-xs text-text-secondary">
            Quello che chiedi all'AI con questo account conta sul tuo piano ChatGPT. L'utilizzo si vede e si gestisce
            nelle impostazioni di ChatGPT.
          </p>
          <div className="flex justify-end pt-1">
            <Button variant="primary" onClick={welcome}>
              Ho capito
            </Button>
          </div>
        </div>
      </Modal>
      {/* Keyed: it stays the same element through a disconnect, with what it has to say about it. */}
      <PlanControls key="plan" account={account} />
    </div>
  );
}

type Phase = "idle" | "starting" | "browser";

/**
 * Adds a ChatGPT account, or signs in again for one that was disconnected.
 * There is nothing to type: the sign-in happens in the system browser.
 */
export function ChatGptConnect({ account, onSaved, onCancel }: AiAccountFormProps) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  // Leaving the form gives up a sign-in that is still waiting for the browser.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      attempt.current?.abort();
    };
  }, []);

  const start = async () => {
    const controller = new AbortController();
    attempt.current = controller;
    setPhase("starting");
    setError(null);
    try {
      const result = await signInWithChatGpt({
        accountId: account?.id,
        signal: controller.signal,
        onBrowserOpened: () => {
          if (mounted.current) setPhase("browser");
        },
      });
      if (mounted.current) onSaved({ id: result.accountId, kind: "chatgpt" });
    } catch (err) {
      if (!mounted.current) return;
      setPhase("idle");
      const cancelled = err instanceof ChatGptSignInError && err.reason === "cancelled";
      if (!cancelled) {
        setError(err instanceof ChatGptSignInError ? err.message : "Non sono riuscito a completare l'accesso. Riprova.");
      }
    } finally {
      if (attempt.current === controller) attempt.current = null;
    }
  };

  if (isConnected(account)) {
    const email = readRegistration(account.meta)?.email;
    return (
      <div className="space-y-3">
        <p className="text-sm text-text-primary">{email ? `Collegato come ${email}.` : "Collegato."}</p>
        <p className="text-xs text-text-tertiary">
          Per collegare un altro account ChatGPT usa «Aggiungi account».
        </p>
        <div className="flex justify-end">
          <Button onClick={onCancel}>Chiudi</Button>
        </div>
      </div>
    );
  }

  if (phase !== "idle") {
    return (
      <div className="space-y-3">
        <p className="text-sm text-text-primary" role="status">
          {phase === "browser" ? "Completa l'accesso nel browser che si è aperto." : "Apro il browser..."}
        </p>
        <p className="text-xs text-text-tertiary">Quando hai finito torna qui: l'account compare da solo.</p>
        <div className="flex justify-end">
          <Button onClick={() => attempt.current?.abort()}>Annulla</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-text-primary">
        {account ? "Accedi di nuovo con il tuo account ChatGPT." : "Usa il tuo piano ChatGPT (Plus o Pro), senza chiave API."}
      </p>
      <BeforeSignIn />
      {error && (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Annulla</Button>
        {/* Black in every theme, as OpenAI asks for this button. Its logo is not drawn here: only the approved asset may be used. */}
        <button
          type="button"
          onClick={() => void start()}
          className="inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium rounded-md transition-colors bg-black text-white hover:bg-neutral-800 border border-white/20"
        >
          Continua con ChatGPT
        </button>
      </div>
    </div>
  );
}
