import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { removeAccountFromLines } from "@/services/ai/line";
import { deleteAiAccount } from "@/services/db/aiAccounts";
import type { AiAccount } from "@/services/ai/types";
import { AiAccountForm } from "./AiAccountForm";
import { checkAiAccount, type AiAccountCheck } from "./accountCheck";
import { aiAccountKindLabel, getAiAccountKind, listAiAccountKinds, type AiAccountKindDef } from "./accountKinds";
import { addAccountToLines } from "./lineDefaults";

type Editing = { picking: true } | { picking: false; def: AiAccountKindDef; account: AiAccount | null } | null;

interface CheckState {
  /** What the check was run against: a changed key or address makes it stale. */
  signature: string;
  result: AiAccountCheck | "checking";
}

function signatureOf(account: AiAccount): string {
  return JSON.stringify([account.kind, account.baseUrl, account.secret]);
}

interface Props {
  accounts: AiAccount[];
  /** Called after an account was added, changed or deleted. */
  onChanged: () => void;
}

export function AiAccountsSection({ accounts, onChanged }: Props) {
  const [editing, setEditing] = useState<Editing>(null);
  const [checks, setChecks] = useState<Record<string, CheckState>>({});
  const [shown, setShown] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<AiAccount | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const checksRef = useRef(checks);
  checksRef.current = checks;
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const runCheck = useCallback(async (account: AiAccount) => {
    const signature = signatureOf(account);
    setChecks((prev) => ({ ...prev, [account.id]: { signature, result: "checking" } }));
    const result = await checkAiAccount(account);
    if (!mounted.current) return;
    setChecks((prev) => (prev[account.id]?.signature === signature ? { ...prev, [account.id]: { signature, result } } : prev));
  }, []);

  // Each account is checked once when it appears, and again when its key or address changes.
  useEffect(() => {
    for (const account of accounts) {
      if (checksRef.current[account.id]?.signature !== signatureOf(account)) void runCheck(account);
    }
  }, [accounts, runCheck]);

  const handleSaved = async (account: AiAccount, isNew: boolean) => {
    setEditing(null);
    setNotice(null);
    if (isNew) {
      try {
        const added = await addAccountToLines(account);
        if (!added) setNotice("Account aggiunto. Per usarlo, aggiungi un passo qui sotto e scegli il modello.");
      } catch {
        setNotice("Account aggiunto. Non sono riuscito a metterlo nelle linee: aggiungilo tu qui sotto.");
      }
    }
    onChanged();
  };

  const confirmDelete = async () => {
    const account = deleting;
    if (!account) return;
    setDeleting(null);
    try {
      await removeAccountFromLines(account.id);
      await deleteAiAccount(account.id);
    } catch {
      setNotice("Non sono riuscito a eliminare l'account. Riprova.");
    }
    onChanged();
  };

  const startEdit = (account: AiAccount) => {
    const def = getAiAccountKind(account.kind);
    if (def) setEditing({ picking: false, def, account });
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-text-tertiary">
        Gli account con cui l'app usa l'AI. Le chiavi restano su questo computer, cifrate.
      </p>

      {accounts.length === 0 && !editing && (
        <div className="rounded-md border border-dashed border-border-primary px-4 py-5 text-center">
          <p className="text-sm text-text-secondary">Nessun account AI</p>
          <p className="text-xs text-text-tertiary mt-1">
            Aggiungine uno per avere riassunti, bozze di risposta e le altre funzioni.
          </p>
        </div>
      )}

      {accounts.length > 0 && (
        <ul className="space-y-1.5">
          {accounts.map((account) => {
            const check = checks[account.id]?.result;
            const failed = check && check !== "checking" && !check.ok ? check.message : null;
            return (
              <li key={account.id} className="rounded-md border border-border-primary px-3 py-2">
                <div className="flex items-center gap-2">
                  <StatusDot check={check} />
                  <div className="min-w-0 flex-1">
                    <span className="text-sm text-text-primary truncate block">{account.label}</span>
                    <span className="text-xs text-text-tertiary">{aiAccountKindLabel(account.kind)}</span>
                  </div>
                  <Button
                    onClick={() => {
                      setShown(account.id);
                      void runCheck(account);
                    }}
                    disabled={check === "checking"}
                    className="bg-bg-tertiary text-text-primary border border-border-primary"
                  >
                    Prova
                  </Button>
                  {getAiAccountKind(account.kind) && (
                    <Button
                      variant="ghost"
                      iconOnly
                      icon={<Pencil size={14} />}
                      title="Modifica"
                      aria-label={`Modifica ${account.label}`}
                      onClick={() => startEdit(account)}
                    />
                  )}
                  <Button
                    variant="ghost"
                    iconOnly
                    icon={<Trash2 size={14} />}
                    title="Elimina"
                    aria-label={`Elimina ${account.label}`}
                    onClick={() => setDeleting(account)}
                  />
                </div>
                {failed && <p className="text-xs text-danger mt-1.5">{failed}</p>}
                {shown === account.id && check === "checking" && (
                  <p className="text-xs text-text-tertiary mt-1.5">Prova in corso...</p>
                )}
                {shown === account.id && check && check !== "checking" && check.ok && (
                  <p className="text-xs text-success mt-1.5">Funziona.</p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {notice && <p className="text-xs text-text-secondary">{notice}</p>}

      {!editing && (
        <Button
          icon={<Plus size={14} />}
          onClick={() => {
            setNotice(null);
            setEditing({ picking: true });
          }}
          className="bg-bg-tertiary text-text-primary border border-border-primary"
        >
          Aggiungi account
        </Button>
      )}

      {editing?.picking && (
        <div className="rounded-md border border-border-primary p-3 space-y-2">
          <p className="text-sm text-text-secondary">Che account vuoi aggiungere?</p>
          <div className="space-y-1.5">
            {listAiAccountKinds().map((def) => (
              <button
                key={def.kind}
                type="button"
                onClick={() => setEditing({ picking: false, def, account: null })}
                className="w-full text-left rounded-md border border-border-primary px-3 py-2 hover:bg-bg-hover transition-colors"
              >
                <span className="text-sm text-text-primary block">{def.label}</span>
                <span className="text-xs text-text-tertiary">{def.description}</span>
              </button>
            ))}
          </div>
          <div className="flex justify-end">
            <Button onClick={() => setEditing(null)}>Annulla</Button>
          </div>
        </div>
      )}

      {editing && !editing.picking && (
        <div className="rounded-md border border-border-primary p-3 space-y-3">
          <p className="text-sm text-text-secondary">
            {editing.account ? `Modifica ${editing.account.label}` : editing.def.label}
          </p>
          <KindForm editing={editing} onSaved={handleSaved} onCancel={() => setEditing(null)} />
        </div>
      )}

      <ConfirmDialog
        isOpen={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        title="Eliminare l'account?"
        message={`«${deleting?.label ?? ""}» viene eliminato e tolto dalla linea di fallback e dai lavori automatici.`}
        confirmLabel="Elimina"
        variant="danger"
      />
    </div>
  );
}

function KindForm({
  editing,
  onSaved,
  onCancel,
}: {
  editing: { def: AiAccountKindDef; account: AiAccount | null };
  onSaved: (account: AiAccount, isNew: boolean) => void;
  onCancel: () => void;
}) {
  const isNew = editing.account === null;
  // A kind may bring its own form (a sign-in flow, for example).
  const Form = editing.def.component;
  if (Form) {
    return <Form account={editing.account} onSaved={(account) => onSaved(account, isNew)} onCancel={onCancel} />;
  }
  return (
    <AiAccountForm
      def={editing.def}
      account={editing.account}
      onSaved={(account) => onSaved(account, isNew)}
      onCancel={onCancel}
    />
  );
}

function StatusDot({ check }: { check: AiAccountCheck | "checking" | undefined }) {
  if (check === "checking") {
    return <Loader2 size={12} className="animate-spin text-text-tertiary shrink-0" aria-label="Prova in corso" />;
  }
  const [color, label] = !check
    ? ["bg-text-tertiary/40", "Non ancora provato"]
    : check.ok
      ? ["bg-success", "Funziona"]
      : ["bg-danger", "Non funziona"];
  return <span role="img" aria-label={label} title={label} className={`w-2 h-2 rounded-full shrink-0 ${color}`} />;
}
