import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { aiErrorMessageForCode } from "@/services/ai/errors";
import type { AiLineStep } from "@/services/ai/line";
import type { AiLineStepStatus } from "@/services/ai/router";
import type { AiAccountInfo, AiTier, ModelOption } from "@/services/ai/types";
import { getAiAccountKind } from "./accountKinds";
import { freeModelFor, nextStep } from "./lineDefaults";
import { curatedModelOptions, loadModelOptions, optionsWithCurrent } from "./modelOptions";

const controlClass =
  "bg-bg-tertiary text-text-primary text-sm px-2 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none min-w-0";

interface Props {
  tier: AiTier;
  accounts: AiAccountInfo[];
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
  if (current.cooldown && current.cooldown.until > Date.now()) {
    // The failure's own sentence says more than the one for its code (which, for one, speaks of a key).
    return `In pausa per poco dopo un errore: ${current.cooldown.message ?? aiErrorMessageForCode(current.cooldown.code)}`;
  }
  return null;
}

/** A step with the identity its row keeps while the step is edited or moved. */
interface Row {
  id: number;
  step: AiLineStep;
}

/** A step that waits for the user's yes before it is put on the line. */
interface PendingConsent {
  /** The row whose account is being changed, or "new" for a step being added. */
  rowId: number | "new";
  step: AiLineStep;
  text: string;
}

function sameStep(a: AiLineStep, b: AiLineStep): boolean {
  return a.accountId === b.accountId && a.model === b.model;
}

/**
 * The rows for `steps`, keeping the ids of `previous` wherever a step is
 * still the one it was: in the same place (what follows the editor's own
 * changes), or the same account and model elsewhere (a line reloaded with
 * something removed).
 */
export function reconcileRows(previous: Row[], steps: AiLineStep[], newId: () => number): Row[] {
  if (previous.length === steps.length && steps.every((step, i) => sameStep(step, previous[i]!.step))) {
    return previous;
  }
  const unused = [...previous];
  return steps.map((step) => {
    const found = unused.findIndex((row) => sameStep(row.step, step));
    const id = found === -1 ? newId() : unused.splice(found, 1)[0]!.id;
    return { id, step };
  });
}

/** The ordered steps of a line: which account and model to try first, second, and so on. */
export function AiLineEditor({ tier, accounts, steps, onChange, status }: Props) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  // Accounts the user said no to when "add step" proposed them: the next
  // proposal skips them, unless nothing else is left to propose.
  const [declined, setDeclined] = useState<ReadonlySet<string>>(() => new Set());
  const proposal =
    nextStep(
      accounts.filter((a) => !declined.has(a.id)),
      steps,
      tier,
    ) ?? nextStep(accounts, steps, tier);

  // Rows are keyed by an id of their own, not by what the step says: a row
  // that changes model or place stays the same element, and so keeps the
  // keyboard focus and the model list it loaded.
  const lastId = useRef(0);
  const rowsRef = useRef<Row[]>([]);
  rowsRef.current = reconcileRows(rowsRef.current, steps, () => ++lastId.current);
  const rows = rowsRef.current;

  const [note, setNote] = useState<{ rowId: number; text: string } | null>(null);
  const [asking, setAsking] = useState<PendingConsent | null>(null);

  /** What the user has to accept before this account works on the line, or null. */
  const consentFor = (account: Pick<AiAccountInfo, "kind"> | undefined): string | null =>
    tier === "background" && account ? (getAiAccountKind(account.kind)?.backgroundConsent ?? null) : null;
  const items = useRef(new Map<number, HTMLLIElement>());
  const focusAfterMove = useRef<{ rowId: number; action: "up" | "down" } | null>(null);

  // A moved step keeps the focus on its own arrow (or on the other one, at
  // either end of the line), so it can be moved again from the keyboard.
  useLayoutEffect(() => {
    const wanted = focusAfterMove.current;
    if (!wanted) return;
    focusAfterMove.current = null;
    const item = items.current.get(wanted.rowId);
    const other = wanted.action === "up" ? "down" : "up";
    const button =
      item?.querySelector<HTMLButtonElement>(`button[data-move="${wanted.action}"]:not(:disabled)`) ??
      item?.querySelector<HTMLButtonElement>(`button[data-move="${other}"]:not(:disabled)`);
    button?.focus();
  });

  /** Tells the parent the new line, with each row keeping its id. */
  const commit = (next: Row[]) => {
    rowsRef.current = next;
    setNote(null);
    setAsking(null);
    onChange(next.map((row) => row.step));
  };

  /** Puts on the line the step the user has just said yes to. */
  const acceptAsked = () => {
    if (!asking) return;
    const current = rowsRef.current;
    if (asking.rowId === "new") {
      commit([...current, { id: ++lastId.current, step: asking.step }]);
    } else if (current.some((row) => row.id === asking.rowId)) {
      commit(current.map((row) => (row.id === asking.rowId ? { id: row.id, step: asking.step } : row)));
    } else {
      setAsking(null);
    }
  };

  /** The user said no: a step that was being added is not proposed again while another can be. */
  const declineAsked = () => {
    if (asking?.rowId === "new") {
      const refused = asking.step.accountId;
      setDeclined((before) => new Set(before).add(refused));
    }
    setAsking(null);
  };

  const consentPrompt = (pending: PendingConsent) => (
    <div role="group" aria-label="Conferma" className="mt-1 ml-5.5 flex flex-wrap items-center gap-2">
      <p className="text-xs text-text-primary">{pending.text}</p>
      <Button size="xs" onClick={acceptAsked} className="bg-bg-tertiary text-text-primary border border-border-primary">
        Va bene
      </Button>
      <Button size="xs" onClick={declineAsked}>
        Annulla
      </Button>
    </div>
  );

  const replace = (index: number, step: AiLineStep) =>
    commit(rows.map((row, i) => (i === index ? { id: row.id, step } : row)));

  const changeAccount = (index: number, picked: AiAccountInfo) => {
    const row = rows[index];
    if (!row || picked.id === row.step.accountId) return;
    // Not blindly the default model: if another step already uses it the two
    // steps would be the same one, and the line keeps only the first.
    const model = freeModelFor(picked, steps, tier, index);
    if (model === null) {
      setNote({ rowId: row.id, text: `«${picked.label}» è già nella linea con tutti i suoi modelli.` });
      return;
    }
    const step = { accountId: picked.id, model };
    const consent = consentFor(picked);
    if (consent) {
      // The row keeps its account until the user says yes.
      setNote(null);
      setAsking({ rowId: row.id, step, text: consent });
      return;
    }
    replace(index, step);
  };

  const addStep = () => {
    if (!proposal) return;
    const consent = consentFor(byId.get(proposal.accountId));
    if (consent) {
      setNote(null);
      setAsking({ rowId: "new", step: proposal, text: consent });
      return;
    }
    commit([...rows, { id: ++lastId.current, step: proposal }]);
  };

  /** False when the model was turned down (another step already is that account and model). */
  const changeModel = (index: number, model: string): boolean => {
    const row = rows[index];
    if (!row) return false;
    const step = { accountId: row.step.accountId, model };
    if (steps.some((other, i) => i !== index && sameStep(other, step))) {
      setNote({ rowId: row.id, text: "Questo modello è già in un altro passo della linea." });
      return false;
    }
    replace(index, step);
    return true;
  };

  const move = (index: number, by: -1 | 1) => {
    const target = index + by;
    const moved = rows[index];
    const other = rows[target];
    if (!moved || !other) return;
    const next = [...rows];
    next[index] = other;
    next[target] = moved;
    focusAfterMove.current = { rowId: moved.id, action: by === -1 ? "up" : "down" };
    commit(next);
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
        {rows.map(({ id, step }, index) => {
          const account = byId.get(step.accountId);
          if (!account) return null;
          const position = index + 1;
          const trouble = stepTrouble(step, status);
          const consented = consentFor(account);
          const stepNote = getAiAccountKind(account.kind)?.stepNote;
          const noteText = consented ?? stepNote?.text;
          return (
            <li
              key={id}
              ref={(element) => {
                if (element) items.current.set(id, element);
                else items.current.delete(id);
              }}
            >
              <div className="flex items-center gap-1.5">
                <span className="w-4 text-xs text-text-tertiary text-right shrink-0">{position}</span>
                <select
                  aria-label={`Account del passo ${position}`}
                  value={step.accountId}
                  onChange={(e) => {
                    const picked = byId.get(e.target.value);
                    if (picked) changeAccount(index, picked);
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
                  onChange={(model) => changeModel(index, model)}
                />
                <Button
                  variant="ghost"
                  iconOnly
                  size="xs"
                  icon={<ChevronUp size={14} />}
                  title="Sposta su"
                  aria-label={`Sposta su il passo ${position}`}
                  data-move="up"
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
                  data-move="down"
                  disabled={index === rows.length - 1}
                  onClick={() => move(index, 1)}
                />
                <Button
                  variant="ghost"
                  iconOnly
                  size="xs"
                  icon={<X size={14} />}
                  title="Togli"
                  aria-label={`Togli il passo ${position}`}
                  onClick={() => commit(rows.filter((_, i) => i !== index))}
                />
              </div>
              {note?.rowId === id && (
                <p role="status" className="text-xs text-warning mt-1 ml-5.5">
                  {note.text}
                </p>
              )}
              {asking?.rowId === id && consentPrompt(asking)}
              {noteText && (
                <p className="text-xs text-text-tertiary mt-1 ml-5.5 flex flex-wrap items-center gap-x-2">
                  <span>{noteText}</span>
                  {stepNote?.link && (
                    <button type="button" onClick={stepNote.link.open} className="text-accent hover:underline">
                      {stepNote.link.label}
                    </button>
                  )}
                </p>
              )}
              {trouble && <p className="text-xs text-warning mt-1 ml-5.5">{trouble}</p>}
            </li>
          );
        })}
      </ol>
      {asking?.rowId === "new" && consentPrompt(asking)}
      <Button
        icon={<Plus size={14} />}
        disabled={!proposal}
        onClick={addStep}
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
  account: AiAccountInfo;
  model: string;
  label: string;
  /** Returns false when the model was not accepted. */
  onChange: (model: string) => boolean;
}) {
  const [options, setOptions] = useState<ModelOption[]>(() => curatedModelOptions(account));
  const [draft, setDraft] = useState(model);
  const listId = useId();
  const freeText = getAiAccountKind(account.kind)?.freeTextModel ?? false;

  // The list belongs to one account as it is now: a row that is given
  // another account (or whose key changed) starts again from the curated one.
  const listFor = `${account.id}\u0000${account.revision}`;
  const wanted = useRef(listFor);
  wanted.current = listFor;

  useEffect(() => setDraft(model), [model]);
  useEffect(() => setOptions(curatedModelOptions({ kind: account.kind })), [listFor, account.kind]);

  // The provider's own list is asked for only when the user reaches for the control.
  const loadLive = () => {
    void loadModelOptions(account).then((live) => {
      if (wanted.current === listFor) setOptions(live);
    });
  };

  if (freeText) {
    const commit = () => {
      const typed = draft.trim();
      if (typed !== model && !onChange(typed)) setDraft(model);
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
      onChange={(e) => {
        onChange(e.target.value);
      }}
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
