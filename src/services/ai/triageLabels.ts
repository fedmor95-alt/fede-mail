import type { ThreadTriage } from "./triage";

const WEEKDAYS = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
const MONTHS = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];

/** "Scadenza: domani" and the like for a YYYY-MM-DD date, or null when the text is not one. */
export function deadlineLabel(deadline: string, now = Date.now()): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(deadline);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(date.getTime())) return null;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  // Rounded: a day is 23 or 25 hours long when the clocks change.
  const days = Math.round((date.getTime() - today.getTime()) / 86_400_000);
  const dayAndMonth = `${date.getDate()} ${MONTHS[date.getMonth()] ?? ""}`.trim();
  if (days < 0) return `Scaduta: ${dayAndMonth}`;
  if (days === 0) return "Scadenza: oggi";
  if (days === 1) return "Scadenza: domani";
  if (days < 7) return `Scadenza: ${WEEKDAYS[date.getDay()] ?? dayAndMonth}`;
  return `Scadenza: ${dayAndMonth}`;
}

/** The short labels that say why a thread is among the priority ones. */
export function priorityChips(triage: Pick<ThreadTriage, "reason" | "deadline">, now = Date.now()): string[] {
  const chips: string[] = [];
  if (triage.reason === "reply_needed") chips.push("Chiede una risposta");
  else if (triage.reason === "money") chips.push("Pagamento");
  else if (triage.reason === "personal") chips.push("Personale");
  const deadline = triage.deadline ? deadlineLabel(triage.deadline, now) : null;
  if (deadline) chips.push(deadline);
  else if (triage.reason === "deadline") chips.push("Scadenza");
  return chips;
}
