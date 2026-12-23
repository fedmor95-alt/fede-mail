import { describe, it, expect, beforeEach, vi } from "vitest";

const { settings, accounts } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  accounts: [] as { id: string; label: string }[],
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
}));
vi.mock("@/services/db/aiAccounts", () => ({ listAiAccounts: vi.fn(async () => accounts) }));

import { parseLine, readLine, removeAccountFromLines, resolveLine, validateLine, writeLine } from "./line";
import { onAiConfigChanged } from "./configEvents";

describe("line helpers", () => {
  beforeEach(() => {
    settings.clear();
    accounts.length = 0;
    accounts.push({ id: "a", label: "A" }, { id: "b", label: "B" });
  });

  describe("parseLine", () => {
    it("reads well-formed steps", () => {
      expect(parseLine('[{"accountId":"a","model":"m1"},{"accountId":"b","model":" m2 "}]')).toEqual([
        { accountId: "a", model: "m1" },
        { accountId: "b", model: "m2" },
      ]);
    });

    it("returns an empty line for anything unreadable", () => {
      expect(parseLine(null)).toEqual([]);
      expect(parseLine("")).toEqual([]);
      expect(parseLine("not json")).toEqual([]);
      expect(parseLine('{"accountId":"a"}')).toEqual([]);
    });

    it("skips malformed steps and keeps the rest", () => {
      expect(parseLine('[null, 3, {"model":"m"}, {"accountId":""}, {"accountId":"a"}, {"accountId":"b","model":7}]')).toEqual([
        { accountId: "a", model: "" },
        { accountId: "b", model: "" },
      ]);
    });
  });

  describe("validateLine", () => {
    it("drops steps whose account no longer exists", () => {
      const steps = [
        { accountId: "gone", model: "m" },
        { accountId: "a", model: "m" },
      ];
      expect(validateLine(steps, ["a", "b"])).toEqual([{ accountId: "a", model: "m" }]);
    });

    it("drops exact repeats but keeps the same account with another model", () => {
      const steps = [
        { accountId: "a", model: "big" },
        { accountId: "a", model: "small" },
        { accountId: "a", model: "big" },
      ];
      expect(validateLine(steps, ["a"])).toEqual([
        { accountId: "a", model: "big" },
        { accountId: "a", model: "small" },
      ]);
    });
  });

  describe("read and write", () => {
    it("keeps the two lines apart", async () => {
      await writeLine("interactive", [{ accountId: "a", model: "big" }]);
      await writeLine("background", [{ accountId: "b", model: "small" }]);

      expect(await readLine("interactive")).toEqual([{ accountId: "a", model: "big" }]);
      expect(await readLine("background")).toEqual([{ accountId: "b", model: "small" }]);
      expect(JSON.parse(settings.get("ai_line") ?? "")).toEqual([{ accountId: "a", model: "big" }]);
      expect(JSON.parse(settings.get("ai_background_line") ?? "")).toEqual([{ accountId: "b", model: "small" }]);
    });

    it("does not save steps for unknown accounts", async () => {
      await writeLine("interactive", [
        { accountId: "ghost", model: "m" },
        { accountId: "a", model: " m " },
      ]);
      expect(settings.get("ai_line")).toBe('[{"accountId":"a","model":"m"}]');
    });

    it("drops on read the steps of an account deleted since", async () => {
      await writeLine("interactive", [
        { accountId: "a", model: "m" },
        { accountId: "b", model: "m" },
      ]);
      accounts.splice(0, 1);

      expect(await readLine("interactive")).toEqual([{ accountId: "b", model: "m" }]);
    });

    it("attaches each step's account in order", async () => {
      await writeLine("interactive", [
        { accountId: "b", model: "m" },
        { accountId: "a", model: "m" },
      ]);
      expect((await resolveLine("interactive")).map((s) => s.account.label)).toEqual(["B", "A"]);
    });

    it("reads an empty line when nothing was saved", async () => {
      expect(await readLine("interactive")).toEqual([]);
      expect(await resolveLine("background")).toEqual([]);
    });

    it("announces a saved line so cool-downs start afresh", async () => {
      const listener = vi.fn();
      const stop = onAiConfigChanged(listener);
      await writeLine("interactive", [{ accountId: "a", model: "m" }]);
      stop();
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe("removeAccountFromLines", () => {
    it("takes the account out of both lines and leaves the others", async () => {
      await writeLine("interactive", [
        { accountId: "a", model: "m" },
        { accountId: "b", model: "m" },
      ]);
      await writeLine("background", [{ accountId: "a", model: "s" }]);

      await removeAccountFromLines("a");

      expect(settings.get("ai_line")).toBe('[{"accountId":"b","model":"m"}]');
      expect(settings.get("ai_background_line")).toBe("[]");
    });

    it("writes nothing when the account is in neither line", async () => {
      await writeLine("interactive", [{ accountId: "b", model: "m" }]);
      const listener = vi.fn();
      const stop = onAiConfigChanged(listener);

      await removeAccountFromLines("a");

      stop();
      expect(listener).not.toHaveBeenCalled();
      expect(settings.has("ai_background_line")).toBe(false);
    });
  });
});
