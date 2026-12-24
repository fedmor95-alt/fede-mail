import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/Button";
import {
  ChatGptSignInError,
  markChatGptWelcomed,
  signInWithChatGpt,
  signOutChatGpt,
} from "@/services/ai/chatgpt/auth";
import { CHATGPT_USAGE_URL, tauriTransport } from "@/services/ai/chatgpt/config";
import { readRegistration } from "@/services/ai/chatgpt/credentials";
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
  return !!account && account.hasSecret && readRegistration(account.meta) !== null;
}

/** What the user should know before the browser opens. */
function BeforeSignIn() {
  return (
    <ul className="text-xs text-text-secondary space-y-1 list-disc pl-4">
      <li>A OpenAI arriva il testo delle mail su cui chiedi all'AI di lavorare.</li>
      <li>L'uso conta sul tuo piano ChatGPT.</li>
      <li>L'accesso resta salvato solo su questo computer, cifrato.</li>
    </ul>
  );
}

/** "Using your ChatGPT plan", the link to the usage page and the way out. */
function PlanControls({ account }: { account: AiAccountInfo }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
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
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-xs text-text-secondary">Usa il piano ChatGPT</span>
        <button
          type="button"
          onClick={() => void tauriTransport.openUrl(CHATGPT_USAGE_URL).catch(() => {})}
          className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
        >
          Gestisci utilizzo
          <ExternalLink size={11} aria-hidden="true" />
        </button>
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

/** Under a ChatGPT account in the list: how it is paid for, and the notice shown once after the first sign-in. */
export function ChatGptAccountRow({ account, onEdit }: AiAccountRowProps) {
  const registration = readRegistration(account.meta);
  const [dismissed, setDismissed] = useState(false);
  const connected = isConnected(account);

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
      {connected && !registration?.welcomed && !dismissed && (
        <div key="welcome" className="flex items-start gap-2 rounded-md bg-bg-tertiary px-2.5 py-2">
          <p className="text-xs text-text-secondary flex-1">
            Stai usando il tuo piano ChatGPT: quello che chiedi all'AI con questo account conta sul piano.
          </p>
          <Button
            size="xs"
            onClick={() => {
              setDismissed(true);
              void markChatGptWelcomed(account.id).catch(() => {});
            }}
            className="bg-bg-primary text-text-primary border border-border-primary shrink-0"
          >
            Ho capito
          </Button>
        </div>
      )}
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
        <Button variant="primary" onClick={() => void start()}>
          Continua con ChatGPT
        </Button>
      </div>
    </div>
  );
}
