// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});

import { getDb } from "@/services/db/connection";
import { runMigrations } from "./migrations";
import { searchMessages } from "./search";
import { getSmartFolderSearchQuery, getSmartFolderUnreadCount } from "../search/smartFolderQuery";
import { addTestMail, openRealSqlite, type TestMail } from "@/test/realSqlite";

/**
 * The search as SQLite really runs it: the full-text index (trigram), the
 * date filters against dates stored in milliseconds, the smart folders.
 */
let db: ReturnType<typeof openRealSqlite>["db"];

const add = (mail: TestMail) => addTestMail(db, mail);
const ids = async (query: string, accountId?: string, limit?: number) =>
  (await searchMessages(query, accountId, limit)).map((r) => r.message_id);
const day = (year: number, month: number, date: number, hour = 12) => new Date(year, month - 1, date, hour).getTime();

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  const opened = openRealSqlite();
  db = opened.db;
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  await runMigrations();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("search on a real SQLite database", () => {
  describe("dates", () => {
    beforeEach(async () => {
      await add({ id: "feb", subject: "Febbraio", date: day(2026, 2, 28, 23) });
      await add({ id: "mar-first", subject: "Primo marzo", date: new Date(2026, 2, 1, 0, 0, 0).getTime() });
      await add({ id: "mar-mid", subject: "Metà marzo", date: day(2026, 3, 15) });
      await add({ id: "mar-last", subject: "Fine marzo", date: day(2026, 3, 31, 23) });
      await add({ id: "apr", subject: "Aprile", date: new Date(2026, 3, 1, 0, 0, 0).getTime() });
    });

    it("after: selects the messages of that day and later, newest first", async () => {
      expect(await ids("after:2026/03/01")).toEqual(["apr", "mar-last", "mar-mid", "mar-first"]);
      expect(await ids("after:2026/04/02")).toEqual([]);
    });

    it("before: selects the messages before that day", async () => {
      expect(await ids("before:2026/03/01")).toEqual(["feb"]);
      expect(await ids("before:2026/02/28")).toEqual([]);
    });

    it("the two together select a period", async () => {
      expect(await ids("after:2026/03/01 before:2026/04/01")).toEqual(["mar-last", "mar-mid", "mar-first"]);
      // With words too: ordered by relevance, so only the set is checked.
      expect((await ids("marzo after:2026/03/10 before:2026/04/01")).sort()).toEqual(["mar-last", "mar-mid"]);
    });
  });

  describe("smart folders", () => {
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 2, 15, 10, 0));
      await add({ id: "today", subject: "Oggi", date: day(2026, 3, 15, 9), isStarred: true });
      await add({ id: "five-days", subject: "Cinque giorni fa", date: day(2026, 3, 10), isStarred: true, isRead: true });
      await add({ id: "edge", subject: "Sette giorni fa", date: new Date(2026, 2, 8, 0, 0).getTime(), isStarred: true });
      await add({ id: "eight-days", subject: "Otto giorni fa", date: day(2026, 3, 7), isStarred: true });
      await add({ id: "twenty-days", subject: "Venti giorni fa", date: day(2026, 2, 23), isStarred: true });
      await add({ id: "two-months", subject: "Due mesi fa", date: day(2026, 1, 10), isStarred: true });
      await add({ id: "plain", subject: "Senza stella", date: day(2026, 3, 14) });
    });

    const folder = async (query: string) => {
      const { sql, params } = getSmartFolderSearchQuery(query, "acc1");
      return ((await db.select(sql, params)) as { message_id: string }[]).map((r) => r.message_id);
    };

    it("the default folder shows the starred mail of the last seven days only", async () => {
      expect(await folder("is:starred after:__LAST_7_DAYS__")).toEqual(["today", "five-days", "edge"]);
    });

    it("__LAST_30_DAYS__ and __TODAY__ select by date too", async () => {
      expect(await folder("is:starred after:__LAST_30_DAYS__")).toEqual([
        "today", "five-days", "edge", "eight-days", "twenty-days",
      ]);
      expect(await folder("after:__TODAY__")).toEqual(["today"]);
      expect(await folder("is:starred before:__TODAY__ after:__LAST_7_DAYS__")).toEqual(["five-days", "edge"]);
    });

    it("counts the unread mail of the period", async () => {
      const { sql, params } = getSmartFolderUnreadCount("is:starred after:__LAST_7_DAYS__", "acc1");
      expect(await db.select(sql, params)).toEqual([{ count: 2 }]);
    });
  });

  describe("free text", () => {
    beforeEach(async () => {
      await add({
        id: "exact",
        fromName: "Mario Rossi",
        fromAddress: "mario@rossi.it",
        subject: "Fattura di marzo",
        snippet: "In allegato la fattura di marzo",
        body: "Buongiorno, in allegato la fattura di marzo. Saluti",
        date: day(2026, 3, 5),
      });
      await add({
        id: "both-words",
        fromName: "Anna Bianchi",
        fromAddress: "anna@bianchi.example",
        subject: "Marzo: la fattura è in ritardo",
        snippet: "Ti scrivo per il ritardo",
        date: day(2026, 3, 9),
      });
      await add({
        id: "one-word",
        fromName: "Luca",
        fromAddress: "luca@example.com",
        subject: "Vacanze",
        snippet: "Andiamo al mare a marzo?",
        date: day(2026, 3, 12),
      });
      await add({
        id: "other",
        fromName: "Newsletter",
        fromAddress: "news@example.com",
        subject: "Offerte della settimana: 5G a casa",
        snippet: "Scopri le offerte",
        date: day(2026, 3, 13),
      });
    });

    it("finds the messages that have every word, wherever the words are", async () => {
      expect((await ids("fattura marzo")).sort()).toEqual(["both-words", "exact"]);
      // Not only as an exact phrase, and whatever the case.
      expect((await ids("MARZO fattura")).sort()).toEqual(["both-words", "exact"]);
    });

    it("puts first the message that has the text exactly as typed", async () => {
      expect(await ids("fattura di marzo")).toEqual(["exact"]);
      expect((await ids("fattura marzo"))[0]).toBe("exact");
    });

    it("does the same next to operators", async () => {
      expect(await ids("fattura marzo from:anna")).toEqual(["both-words"]);
      expect(await ids("from:rossi.it fattura")).toEqual(["exact"]);
    });

    it("does not fail on characters that are FTS5 syntax", async () => {
      const hostile = [
        "mario@rossi.it",
        "from:mario mario@rossi.it",
        "is:unread fattura-2026.pdf",
        `is:unread dice "ciao`,
        "is:unread NEAR(a b) AND OR NOT * ^ : -x",
        "is:unread subject : (parentesi) {graffe} [quadre]",
        `is:unread "`,
        "is:unread col:umn",
        "is:unread 100%_vero\\",
        `"); DROP TABLE messages; --`,
        "is:unread \u0000 nul",
      ];
      for (const query of hostile) {
        await expect(searchMessages(query)).resolves.toBeInstanceOf(Array);
      }
      expect(await ids("mario@rossi.it")).toEqual(["exact"]);
      expect(await ids("is:unread mario@rossi.it")).toEqual(["exact"]);
      // The table is still there.
      expect(await ids("fattura di marzo")).toEqual(["exact"]);
    });

    it("applies the words too short for the index to subject, sender and preview", async () => {
      // "5G" cannot be found by the trigram index.
      expect(await ids("offerte 5G")).toEqual(["other"]);
      expect(await ids("5G")).toEqual(["other"]);
      expect(await ids("offerte 9Z")).toEqual([]);
    });

    it("when no message has every word, gives the best partial matches", async () => {
      // Nobody wrote all three words: the messages with most of them come first.
      const found = await ids("fattura marzo idraulico");
      expect(found.slice(0, 2).sort()).toEqual(["both-words", "exact"]);
      expect(found).toContain("one-word");
      expect(found).not.toContain("other");
    });

    it("leaves the words that say nothing out of the partial matches", async () => {
      // "della" is in the newsletter's subject, but it is not what is being looked for.
      expect(await ids("idraulico della fattura")).toEqual(expect.arrayContaining(["exact", "both-words"]));
      expect(await ids("idraulico della fattura")).not.toContain("other");
    });

    it("finds nothing, without partial matches, for a single word nobody wrote", async () => {
      expect(await ids("idraulico")).toEqual([]);
    });

    it("with match any, ranks the messages with more of the words first", async () => {
      const rows = await searchMessages("fattura marzo ritardo", undefined, 10, { match: "any" });
      expect(rows[0]?.message_id).toBe("both-words");
      expect(rows.map((r) => r.message_id).sort()).toEqual(["both-words", "exact", "one-word"]);
    });

    it("keeps to the account asked for", async () => {
      await add({ id: "elsewhere", accountId: "acc2", subject: "Fattura di marzo", date: day(2026, 3, 6) });
      expect((await ids("fattura di marzo")).sort()).toEqual(["elsewhere", "exact"]);
      expect(await ids("fattura di marzo", "acc2")).toEqual(["elsewhere"]);
    });

    it("searches an operator with a useless value as plain text", async () => {
      await add({ id: "literal", subject: "Scrivi has:nothing nel campo", date: day(2026, 3, 14) });
      expect(await ids("has:nothing")).toEqual(["literal"]);
    });
  });
});
