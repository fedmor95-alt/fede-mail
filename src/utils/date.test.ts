import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { formatRelativeDate } from "./date";

describe("formatRelativeDate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // A Wednesday.
    vi.setSystemTime(new Date(2026, 11, 23, 15, 30));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the time for today, in the Italian way", () => {
    expect(formatRelativeDate(new Date(2026, 11, 23, 9, 5).getTime())).toBe("9:05");
    expect(formatRelativeDate(new Date(2026, 11, 23, 14, 0).getTime())).toBe("14:00");
  });

  it("says «Ieri» for yesterday, whatever the language of the system", () => {
    expect(formatRelativeDate(new Date(2026, 11, 22, 23, 50).getTime())).toBe("Ieri");
    expect(formatRelativeDate(new Date(2026, 11, 22, 0, 10).getTime())).toBe("Ieri");
  });

  it("names the day within the last week, and the month before that, in Italian", () => {
    expect(formatRelativeDate(new Date(2026, 11, 21, 10, 0).getTime())).toBe("lun");
    expect(formatRelativeDate(new Date(2026, 11, 18, 10, 0).getTime())).toBe("ven");
    expect(formatRelativeDate(new Date(2026, 7, 3, 10, 0).getTime())).toBe("3 ago");
    expect(formatRelativeDate(new Date(2025, 4, 9, 10, 0).getTime())).toBe("9 mag 2025");
  });
});
