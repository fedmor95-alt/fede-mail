import { describe, it, expect } from "vitest";
import { deadlineLabel, priorityChips } from "./triageLabels";

// Wednesday 23 December 2026, mid-morning.
const NOW = new Date(2026, 11, 23, 10, 30).getTime();

describe("deadlineLabel", () => {
  it("names today and tomorrow", () => {
    expect(deadlineLabel("2026-12-23", NOW)).toBe("Scadenza: oggi");
    expect(deadlineLabel("2026-12-24", NOW)).toBe("Scadenza: domani");
  });

  it("names the weekday within a week, then the date", () => {
    expect(deadlineLabel("2026-12-25", NOW)).toBe("Scadenza: venerdì");
    expect(deadlineLabel("2026-12-29", NOW)).toBe("Scadenza: martedì");
    expect(deadlineLabel("2026-12-30", NOW)).toBe("Scadenza: 30 dic");
    expect(deadlineLabel("2027-01-15", NOW)).toBe("Scadenza: 15 gen");
  });

  it("says when the date has passed", () => {
    expect(deadlineLabel("2026-12-22", NOW)).toBe("Scaduta: 22 dic");
  });

  it("counts whole days, late in the evening too", () => {
    const lateEvening = new Date(2026, 11, 23, 23, 50).getTime();
    expect(deadlineLabel("2026-12-24", lateEvening)).toBe("Scadenza: domani");
    expect(deadlineLabel("2026-12-23", lateEvening)).toBe("Scadenza: oggi");
  });

  it("gives nothing for text that is not a date", () => {
    expect(deadlineLabel("domani", NOW)).toBeNull();
    expect(deadlineLabel("", NOW)).toBeNull();
  });
});

describe("priorityChips", () => {
  it("says why the thread is a priority", () => {
    expect(priorityChips({ reason: "reply_needed" }, NOW)).toEqual(["Chiede una risposta"]);
    expect(priorityChips({ reason: "money" }, NOW)).toEqual(["Pagamento"]);
    expect(priorityChips({ reason: "personal" }, NOW)).toEqual(["Personale"]);
    expect(priorityChips({ reason: "none" }, NOW)).toEqual([]);
  });

  it("shows the deadline, with its day when the model gave one", () => {
    expect(priorityChips({ reason: "deadline", deadline: "2026-12-24" }, NOW)).toEqual(["Scadenza: domani"]);
    expect(priorityChips({ reason: "deadline" }, NOW)).toEqual(["Scadenza"]);
  });

  it("shows a deadline next to another reason", () => {
    expect(priorityChips({ reason: "money", deadline: "2026-12-23" }, NOW)).toEqual(["Pagamento", "Scadenza: oggi"]);
    expect(priorityChips({ reason: "reply_needed", deadline: "2026-12-25" }, NOW)).toEqual(["Chiede una risposta", "Scadenza: venerdì"]);
  });
});
