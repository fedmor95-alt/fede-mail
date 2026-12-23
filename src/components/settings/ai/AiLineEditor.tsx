import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronUp, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { aiErrorMessageForCode } from "@/services/ai/errors";
import type { AiLineStep } from "@/services/ai/line";
import type { AiLineStepStatus } from "@/services/ai/router";
import type { AiAccount, AiTier, ModelOption } from "@/services/ai/types";
import { getAiAccountKind } from "./accountKinds";
import { defaultModelFor, nextStep } from "./lineDefaults";
import { curatedModelOptions, loadModelOptions, optionsWithCurrent } from "./modelOptions";

const controlClass =
  "bg-bg-tertiary text-text-primary text-sm px-2 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none min-w-0";

interface Props {
  tier: AiTier;
  accounts: AiAccount[];
  steps: AiLineStep[];
  /** Called with the whole line after every change; the parent saves it. */
  onChange: (steps: AiLineStep[]) => void;
  /** How the router sees the steps right now: which ones it is skipping, and why. */
  status?: AiLineStepStatus[];
}

/** Why a step is not being used at the moment, or null when it is. */
function stepTrouble(step: AiLineStep, status: AiLineStepStatus[] | undefined): string | null {
  if (!step.model) return "Scegli un modello: senza, questo passo viene saltato.";
  const current = status?.find((s) => s.accountId === step.accountId && s.model === step.model);
  if (!current) return null;
  if (current.problem) return "Questo account non è pronto: controllalo qui sopra.";
  if (current.cooldown) return `In pausa per poco dopo un errore: ${aiErrorMessageForCode(current.cooldown.code)}`;
  return null;
}

/** The ordered steps of a line: which account and model to try first, second, and so on. */
export function AiLineEditor({ tier, accounts, steps, onChange, status }: Props) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const proposal = nextStep(accounts, steps, tier);

  const replace = (index: number, step: AiLineStep) => onChange(steps.map((s, i) => (i === index ? step : s)));
  const move = (index: number, by: -1 | 1) => {
    const target = index + by;
    const moved = steps[index];
    const other = steps[target];
    if (!moved || !other) return;
    const next = [...steps];
    next[index] = other;
    next[target] = moved;
    onChange(next);
  };

  if (accounts.length === 0) {
    return <p className="text-xs text-text-tertiary">Aggiungi prima un account.</p>;
  }

  return (
    <div className="space-y-2">
      {steps.length === 0 && (
        <p className="text-xs text-text-tertiary">
          {tier === "background"
            ? "Nessun account: i lavori automatici sono fermi."
            : "Nessun passo: le funzioni AI non possono rispondere."}
        </p>
      )}
      <ol className="space-y-1.5">
        {steps.map((step, index) => {
          const account = byId.get(step.accountId);
          if (!account) return null;
          const position = index + 1;
          const trouble = stepTrouble(step, status);
          return (
            <li key={`${step.accountId}:${step.model}:${index}`}>
              <div className="flex items-center gap-1.5">
                <span className="w-4 text-xs text-text-tertiary text-right shrink-0">{position}</span>
                <select
                  aria-label={`Account del passo ${position}`}
                  value={step.accountId}
                  onChange={(e) => {
                    const picked = byId.get(e.target.value);
                    if (picked) replace(index, { accountId: picked.id, model: defaultModelFor(picked, tier) });
                  }}
                  className={`${controlClass} w-40`}
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
                <ModelControl
                  account={account}
                  model={step.model}
                  label={`Modello del passo ${position}`}
                  onChange={(model) => replace(index, { accountId: step.accountId, model })}
                />
                <Button
                  variant="ghost"
                  iconOnly
                  size="xs"
                  icon={<ChevronUp size={14} />}
                  title="Sposta su"
                  aria-label={`Sposta su il passo ${position}`}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                />
                <Button
                  variant="ghost"
                  iconOnly
                  size="xs"
                  icon={<ChevronDown size={14} />}
                  title="Sposta giù"
                  aria-label={`Sposta giù il passo ${position}`}
                  disabled={index === steps.length - 1}
                  onClick={() => move(index, 1)}
                />
                <Button
                  variant="ghost"
                  iconOnly
                  size="xs"
                  icon={<X size={14} />}
                  title="Togli"
                  aria-label={`Togli il passo ${position}`}
                  onClick={() => onChange(steps.filter((_, i) => i !== index))}
                />
              </div>
              {trouble && <p className="text-xs text-warning mt-1 ml-5.5">{trouble}</p>}
            </li>
          );
        })}
      </ol>
      <Button
        icon={<Plus size={14} />}
        disabled={!proposal}
        onClick={() => proposal && onChange([...steps, proposal])}
        className="bg-bg-tertiary text-text-primary border border-border-primary"
      >
        Aggiungi passo
      </Button>
    </div>
  );
}

function ModelControl({
  account,
  model,
  label,
  onChange,
}: {
  account: AiAccount;
  model: string;
  label: string;
  onChange: (model: string) => void;
}) {
  const [options, setOptions] = useState<ModelOption[]>(() => curatedModelOptions(account));
  const [draft, setDraft] = useState(model);
  const listId = useId();
  const freeText = getAiAccountKind(account.kind)?.freeTextModel ?? false;

  useEffect(() => setDraft(model), [model]);
  useEffect(() => setOptions(curatedModelOptions(account)), [account]);

  // The provider's own list is asked for only when the user reaches for the control.
  const loadLive = () => {
    let current = true;
    void loadModelOptions(account).then((live) => {
      if (current) setOptions(live);
    });
    return () => {
      current = false;
    };
  };

  if (freeText) {
    const commit = () => {
      const typed = draft.trim();
      if (typed !== model) onChange(typed);
    };
    return (
      <>
        <input
          aria-label={label}
          list={listId}
          value={draft}
          placeholder="Nome del modello"
          spellCheck={false}
          onFocus={loadLive}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className={`${controlClass} flex-1`}
        />
        <datalist id={listId}>
          {options.map((m) => (
            <option key={m.id} value={m.id} />
          ))}
        </datalist>
      </>
    );
  }

  return (
    <select
      aria-label={label}
      value={model}
      onFocus={loadLive}
      onMouseDown={loadLive}
      onChange={(e) => onChange(e.target.value)}
      className={`${controlClass} flex-1`}
    >
      {!model && <option value="">Scegli un modello</option>}
      {optionsWithCurrent(options, model).map((m) => (
        <option key={m.id} value={m.id}>
          {m.label}
        </option>
      ))}
    </select>
  );
}
