import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { createAiAccount, updateAiAccount } from "@/services/db/aiAccounts";
import type { AiAccountFormProps, AiAccountKindDef } from "./accountKinds";

interface Props extends AiAccountFormProps {
  def: AiAccountKindDef;
}

/** The standard form: a name plus the inputs the kind asks for. */
export function AiAccountForm({ def, account, onSaved, onCancel }: Props) {
  const [label, setLabel] = useState(account?.label ?? def.defaults.label);
  const [baseUrl, setBaseUrl] = useState(account?.baseUrl ?? def.defaults.baseUrl ?? "");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const values = { baseUrl, secret };
  const setters = { baseUrl: setBaseUrl, secret: setSecret };

  const missing = (): string | null => {
    if (!label.trim()) return "Scrivi un nome per questo account.";
    for (const field of def.fields) {
      if (!field.required) continue;
      // When editing, an empty key means "keep the one already saved".
      if (field.key === "secret" && account?.secret) continue;
      if (!values[field.key].trim()) return `Manca: ${field.label.toLowerCase()}.`;
    }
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
      const hasUrl = def.fields.some((f) => f.key === "baseUrl");
      const typedSecret = secret.trim();
      if (account) {
        await updateAiAccount(account.id, {
          label: label.trim(),
          ...(hasUrl ? { baseUrl: baseUrl.trim() } : {}),
          ...(typedSecret ? { secret: typedSecret } : {}),
        });
        onSaved({
          ...account,
          label: label.trim(),
          baseUrl: hasUrl ? baseUrl.trim() : account.baseUrl,
          secret: typedSecret || account.secret,
        });
      } else {
        const created = await createAiAccount({
          kind: def.kind,
          label: label.trim(),
          baseUrl: hasUrl ? baseUrl.trim() : null,
          secret: typedSecret || null,
        });
        onSaved(created);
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
      {def.fields.map((field) => (
        <div key={field.key}>
          <TextField
            label={field.label}
            type={field.key === "secret" ? "password" : "text"}
            autoComplete="off"
            spellCheck={false}
            value={values[field.key]}
            onChange={(e) => setters[field.key](e.target.value)}
            placeholder={
              field.key === "secret" && account?.secret ? "Lascia vuoto per tenere quella salvata" : field.placeholder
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
          {field.help && <p className="text-xs text-text-tertiary mt-1">{field.help}</p>}
        </div>
      ))}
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
