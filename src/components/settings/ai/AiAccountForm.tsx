import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { createAiAccount, updateAiAccount } from "@/services/db/aiAccounts";
import { addressOrigin, isOnThisComputer, isUnprotectedAddress } from "@/services/ai/providers/address";
import type { AiAccountFormProps, AiAccountKindDef } from "./accountKinds";

interface Props extends AiAccountFormProps {
  def: AiAccountKindDef;
}

/**
 * The standard form: a name plus the inputs the kind asks for. It belongs to
 * one account (or to one new account of one kind): whoever shows it for
 * another one must give it a different `key`, so nothing typed or loaded for
 * the first is saved onto the second.
 */
export function AiAccountForm({ def, account, onSaved, onCancel }: Props) {
  const [label, setLabel] = useState(account?.label ?? def.defaults.label);
  const [baseUrl, setBaseUrl] = useState(account?.baseUrl ?? def.defaults.baseUrl ?? "");
  const [secret, setSecret] = useState("");
  const [dropSecret, setDropSecret] = useState(false);
  /** The address the user said the saved key may be sent to, though it was saved for another one. */
  const [keyAllowedFor, setKeyAllowedFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const values = { baseUrl, secret };
  const setters = { baseUrl: setBaseUrl, secret: setSecret };
  const hasSavedSecret = !!account?.hasSecret;

  const unprotected = def.fields.some((f) => f.key === "baseUrl") && isUnprotectedAddress(baseUrl);
  /** Whether the account will have a key once saved: a typed one, or the one it already has. */
  const willHaveSecret = secret.trim() !== "" || (hasSavedSecret && !dropSecret);
  const hasUrl = def.fields.some((f) => f.key === "baseUrl");
  const origin = addressOrigin(baseUrl);
  const elsewhere = hasUrl && origin !== null && !isOnThisComputer(baseUrl);
  /** The saved key belongs to another server: it goes to this one only if the user says so. */
  const keyOfAnother =
    hasUrl &&
    hasSavedSecret &&
    !dropSecret &&
    !secret.trim() &&
    origin !== addressOrigin(account?.baseUrl ?? "") &&
    (keyAllowedFor === null || keyAllowedFor !== origin);

  const missing = (): string | null => {
    if (!label.trim()) return "Scrivi un nome per questo account.";
    for (const field of def.fields) {
      if (!field.required) continue;
      // When editing, an empty key means "keep the one already saved".
      if (field.key === "secret" && hasSavedSecret) continue;
      if (!values[field.key].trim()) return `Compila il campo «${field.label}».`;
    }
    if (unprotected && willHaveSecret) {
      return "Questo indirizzo non è protetto e la chiave potrebbe essere letta da altri. Usa un indirizzo che inizia con https://.";
    }
    if (keyOfAnother) return "L'indirizzo è cambiato: scegli cosa fare della chiave salvata.";
    return null;
  };

  const save = async () => {
    const problem = missing();
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const typedSecret = secret.trim();
      if (account) {
        await updateAiAccount(account.id, {
          label: label.trim(),
          ...(hasUrl ? { baseUrl: baseUrl.trim() } : {}),
          // A typed key replaces the saved one; otherwise it stays, unless the user asked to remove it.
          ...(typedSecret ? { secret: typedSecret } : dropSecret ? { secret: null } : {}),
        });
        onSaved({ id: account.id, kind: account.kind });
      } else {
        const created = await createAiAccount({
          kind: def.kind,
          label: label.trim(),
          baseUrl: hasUrl ? baseUrl.trim() : null,
          secret: typedSecret || null,
        });
        onSaved({ id: created.id, kind: created.kind });
      }
    } catch {
      setError("Non sono riuscito a salvare l'account. Riprova.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <TextField label="Nome" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={def.defaults.label} />
      {def.fields.map((field) => {
        const isSecret = field.key === "secret";
        // Only a key the kind can do without can be removed: a required one is replaced.
        const removable = isSecret && !field.required && hasSavedSecret;
        return (
          <div key={field.key}>
            <TextField
              label={field.label}
              type={isSecret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              value={values[field.key]}
              onChange={(e) => {
                setters[field.key](e.target.value);
                if (isSecret) setDropSecret(false);
              }}
              placeholder={
                isSecret && hasSavedSecret
                  ? dropSecret
                    ? "La chiave salvata verrà tolta"
                    : "Lascia vuoto per tenere quella salvata"
                  : field.placeholder
              }
            />
            {field.presets && (
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {field.presets.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setters[field.key](preset.value)}
                    className={`px-2 py-0.5 text-xs rounded border transition-colors ${
                      values[field.key] === preset.value
                        ? "border-accent text-accent"
                        : "border-border-primary text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            )}
            {field.key === "baseUrl" && unprotected && (
              <p className="text-xs text-warning mt-1">
                Questo indirizzo non è protetto: la posta mandata a questo server potrebbe essere letta da altri lungo il
                percorso. Se il server lo permette, usa un indirizzo che inizia con https://.
              </p>
            )}
            {field.key === "baseUrl" && elsewhere && !unprotected && (
              <p className="text-xs text-text-tertiary mt-1">
                Questo server non è su questo computer: il testo delle email gli arriva attraverso la rete.
              </p>
            )}
            {isSecret && keyOfAnother && (
              <p className="text-xs text-warning mt-1">
                La chiave salvata era per l'altro indirizzo. Scrivine una nuova, toglila, oppure{" "}
                <button type="button" onClick={() => setKeyAllowedFor(origin)} className="text-accent hover:underline">
                  usa la stessa chiave
                </button>
              </p>
            )}
            {removable && !secret && (
              <p className="text-xs text-text-tertiary mt-1">
                {dropSecret ? "La chiave salvata verrà tolta quando salvi. " : "C'è una chiave salvata. "}
                <button
                  type="button"
                  onClick={() => setDropSecret(!dropSecret)}
                  className="text-accent hover:underline"
                >
                  {dropSecret ? "Tienila" : "Togli la chiave"}
                </button>
              </p>
            )}
            {field.help && <p className="text-xs text-text-tertiary mt-1">{field.help}</p>}
          </div>
        );
      })}
      {error && <p className="text-xs text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onCancel} disabled={saving}>
          Annulla
        </Button>
        <Button type="submit" variant="primary" disabled={saving}>
          {saving ? "Salvataggio..." : account ? "Salva" : "Aggiungi"}
        </Button>
      </div>
    </form>
  );
}
