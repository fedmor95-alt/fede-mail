// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});

import { getDb } from "@/services/db/connection";
import { runMigrations } from "./migrations";
import { searchMessages, searchPartialMatches, searchThreadsByWords } from "./search";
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

// Every test builds the whole database: on a busy computer that alone can take seconds.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });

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

    it("counts nothing for a folder that finds nothing", async () => {
      expect(await folder("??")).toEqual([]);
      const { sql, params } = getSmartFolderUnreadCount("??", "acc1");
      expect(await db.select(sql, params)).toEqual([{ count: 0 }]);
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
      // "di" is not asked for: the message without it has the words that matter.
      expect(await ids("fattura di marzo")).toEqual(["exact", "both-words"]);
      expect((await ids("fattura marzo"))[0]).toBe("exact");
      // Quoted, the text is wanted as it is.
      expect(await ids(`"fattura di marzo"`)).toEqual(["exact"]);
    });

    it("finds a text typed with an article or a preposition, wherever the message has it", async () => {
      await add({ id: "m1", subject: "Bolletta gas", snippet: "Ecco qui", body: "la bolletta di gennaio è pronta", date: day(2026, 1, 5) });
      await add({ id: "m2", subject: "Bolletta di gennaio", snippet: "vedi allegato", date: day(2026, 1, 6) });

      // The short word is only in the text of m1, and nowhere in m2.
      expect((await ids("la bolletta")).sort()).toEqual(["m1", "m2"]);
      expect((await ids("la bolletta"))[0]).toBe("m1");
      expect((await ids("bolletta di gennaio")).sort()).toEqual(["m1", "m2"]);
      expect((await ids(`"bolletta di gennaio"`)).sort()).toEqual(["m1", "m2"]);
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
      expect(await ids(`"fattura di marzo"`)).toEqual(["exact"]);
    });

    it("applies the words too short for the index wherever the index looks", async () => {
      // "5G" cannot be found by the trigram index.
      expect(await ids("offerte 5G")).toEqual(["other"]);
      expect(await ids("5G")).toEqual(["other"]);
      expect(await ids("offerte 9Z")).toEqual([]);

      // Also in the text of a message, not only in its subject and preview.
      await add({ id: "in-body", subject: "Offerte", snippet: "Le novità", body: "Da domani la rete 6E è attiva", date: day(2026, 3, 14) });
      expect(await ids("offerte 6E")).toEqual(["in-body"]);
      expect(await ids("6E")).toEqual(["in-body"]);
      // The text exactly as typed is enough, wherever its short word is.
      await add({ id: "typed", subject: "Rete", snippet: "Ciao", body: "attiva la rete 7K da oggi", date: day(2026, 3, 15) });
      expect(await ids("rete 7K")).toEqual(["typed"]);
    });

    it("finds nothing for text that has no word in it", async () => {
      for (const text of ["??", "!!", `""`, "()", "...", "((", "?!", "« »", "::", "\u0000\u0000\u0000", `""""`, ":)", "''"]) {
        expect(await ids(text), text).toEqual([]);
        expect(await ids(text, "acc1"), text).toEqual([]);
        expect(await searchMessages(text, undefined, 50, { match: "any" }), text).toEqual([]);
        expect(await searchPartialMatches(text), text).toEqual([]);
      }
    });

    it("takes % and _ in an operator's value as the characters they are", async () => {
      await add({ id: "percent", fromName: "aXb", fromAddress: "x@example.com", subject: "Sconto del 100%", date: day(2026, 3, 16) });
      await add({ id: "underscore", fromName: "a_b", fromAddress: "y@example.com", to: "c_d@example.com", subject: "file_finale", date: day(2026, 3, 17) });

      expect(await ids("subject:%")).toEqual(["percent"]);
      expect(await ids("subject:_")).toEqual(["underscore"]);
      expect(await ids("from:a_b")).toEqual(["underscore"]);
      expect(await ids("to:%")).toEqual([]);
      expect(await ids("to:c_d")).toEqual(["underscore"]);
    });

    it("does not fail on input far longer than anything typed", async () => {
      const manyShortWords = Array.from({ length: 1200 }, (_, i) => `${String.fromCharCode(0x4e00 + i)}x`).join(" ");
      const manyLetters = Array.from({ length: 1200 }, (_, i) => String.fromCharCode(0x4e00 + i)).join(" ");
      const hostile = [
        manyShortWords,
        manyLetters,
        `from:${"a".repeat(60_000)}`,
        `subject:${"b".repeat(60_000)} to:${"c".repeat(60_000)} label:${"d".repeat(60_000)}`,
        "x".repeat(100_000),
      ];
      for (const query of hostile) {
        await expect(searchMessages(query)).resolves.toBeInstanceOf(Array);
        await expect(searchMessages(query, "acc1", 50, { match: "any" })).resolves.toBeInstanceOf(Array);
        await expect(searchMessages(query, "acc1", 50, { perThread: true })).resolves.toBeInstanceOf(Array);
        await expect(searchPartialMatches(query)).resolves.toBeInstanceOf(Array);
      }
    });

    it("among messages that match equally well, lists the newest first", async () => {
      // The same mail every month, stored from the oldest.
      for (let month = 1; month <= 9; month++) {
        await add({ id: `luce-${month}`, subject: "La tua bolletta della luce", snippet: "Importo da pagare", date: day(2025, month, 10) });
      }
      expect(await ids("bolletta luce", undefined, 4)).toEqual(["luce-9", "luce-8", "luce-7", "luce-6"]);
    });

    it("gives nothing, not partial matches, when no message has every word", async () => {
      expect(await ids("fattura marzo idraulico")).toEqual([]);
      expect(await ids("idraulico")).toEqual([]);
    });

    it("gives the best partial matches when asked to", async () => {
      // Nobody wrote all three words: the messages with most of them come first.
      const partial = async (query: string) =>
        (await searchMessages(query, undefined, 50, { partialFallback: true })).map((r) => r.message_id);
      const found = await partial("fattura marzo idraulico");
      expect(found.slice(0, 2).sort()).toEqual(["both-words", "exact"]);
      expect(found).toContain("one-word");
      expect(found).not.toContain("other");
      expect((await searchPartialMatches("fattura marzo idraulico")).map((r) => r.message_id)).toEqual(found);

      // A search that finds something is not touched.
      expect((await partial("fattura marzo")).sort()).toEqual(["both-words", "exact"]);
      // Operators still apply in full.
      expect(await partial("fattura marzo idraulico from:anna")).toEqual(["both-words"]);
    });

    it("leaves the words that say nothing out of the partial matches", async () => {
      // "della" is in the newsletter's subject, but it is not what is being looked for.
      const found = (await searchPartialMatches("idraulico della fattura")).map((r) => r.message_id);
      expect(found).toEqual(expect.arrayContaining(["exact", "both-words"]));
      expect(found).not.toContain("other");
    });

    it("has no partial match for a single word nobody wrote", async () => {
      expect(await searchPartialMatches("idraulico")).toEqual([]);
      expect(await searchMessages("idraulico", undefined, 50, { partialFallback: true })).toEqual([]);
    });

    it("can give one message per conversation, the newest conversations first", async () => {
      for (let n = 1; n <= 6; n++) {
        await add({ id: `long-${n}`, threadId: "t-long", subject: "Fattura di marzo: sollecito", date: day(2026, 3, 20 + n) });
      }
      const rows = await searchMessages("fattura marzo", undefined, 50, { perThread: true });
      expect(rows.map((r) => r.message_id)).toEqual(["long-6", "both-words", "exact"]);
      // Without it, every message of the long conversation is a row.
      const flat = await searchMessages("fattura marzo", undefined, 50);
      expect(flat.filter((r) => r.thread_id === "t-long")).toHaveLength(6);
    });

    it("with match any, ranks the messages with more of the words first", async () => {
      const rows = await searchMessages("fattura marzo ritardo", undefined, 10, { match: "any" });
      expect(rows[0]?.message_id).toBe("both-words");
      expect(rows.map((r) => r.message_id).sort()).toEqual(["both-words", "exact", "one-word"]);
    });

    it("keeps to the account asked for", async () => {
      await add({ id: "elsewhere", accountId: "acc2", subject: "Fattura di marzo", date: day(2026, 3, 6) });
      expect((await ids(`"fattura di marzo"`)).sort()).toEqual(["elsewhere", "exact"]);
      expect(await ids(`"fattura di marzo"`, "acc2")).toEqual(["elsewhere"]);
      expect(await ids("fattura marzo", "acc2")).toEqual(["elsewhere"]);
    });

    it("searches an operator with a useless value as plain text", async () => {
      await add({ id: "literal", subject: "Scrivi has:nothing nel campo", date: day(2026, 3, 14) });
      expect(await ids("has:nothing")).toEqual(["literal"]);
    });
  });
});

describe("searchThreadsByWords on a real SQLite database", () => {
  const found = async (words: Parameters<typeof searchThreadsByWords>[0], accountId?: string, limit?: number) =>
    (await searchThreadsByWords(words, accountId, limit)).map((r) => r.message_id);

  beforeEach(async () => {
    await add({ id: "both", threadId: "t-both", subject: "Fattura per Rossi", snippet: "In allegato", date: day(2026, 1, 10) });
    await add({ id: "fattura-old", threadId: "t-f1", subject: "Fattura", snippet: "gennaio", date: day(2026, 1, 5) });
    await add({ id: "fattura-new", threadId: "t-f2", subject: "Fattura", snippet: "marzo", date: day(2026, 3, 5) });
    await add({ id: "plural", threadId: "t-plural", subject: "Le fatture di Rossi", snippet: "Riepilogo", date: day(2026, 2, 1) });
    await add({ id: "none", threadId: "t-none", subject: "Vacanze", snippet: "Mare", date: day(2026, 3, 9) });
  });

  it("puts first the conversations with more of the words, then the newest", async () => {
    expect(await found([{ word: "fattura" }, { word: "rossi" }])).toEqual(["both", "fattura-new", "plural", "fattura-old"]);
  });

  it("counts a word found by its stem, below the word as written", async () => {
    const rows = await searchThreadsByWords([{ word: "fattura", stem: "fattur" }, { word: "rossi" }]);
    expect(rows.map((r) => [r.message_id, r.matchedWords, r.exactWords])).toEqual([
      ["both", 2, 2],
      ["plural", 2, 1],
      ["fattura-new", 1, 1],
      ["fattura-old", 1, 1],
    ]);
  });

  it("gives one message per conversation: the one with the most words, then the newest", async () => {
    await add({ id: "both-reply", threadId: "t-both", subject: "Re: Fattura per Rossi", snippet: "Grazie", date: day(2026, 1, 12) });
    await add({ id: "both-aside", threadId: "t-both", subject: "Re: Fattura", snippet: "A presto", date: day(2026, 1, 14) });

    expect(await found([{ word: "fattura" }, { word: "rossi" }])).toEqual(["both-reply", "fattura-new", "plural", "fattura-old"]);
  });

  it("keeps to the account and to the limit", async () => {
    await add({ id: "elsewhere", accountId: "acc2", threadId: "t-both", subject: "Fattura Rossi", date: day(2026, 4, 1) });

    expect(await found([{ word: "fattura" }, { word: "rossi" }], "acc2")).toEqual(["elsewhere"]);
    expect(await found([{ word: "fattura" }, { word: "rossi" }], "acc1", 2)).toEqual(["both", "fattura-new"]);
    // The same thread id in two accounts is two conversations.
    expect((await found([{ word: "fattura" }, { word: "rossi" }])).slice(0, 2)).toEqual(["elsewhere", "both"]);
  });

  it("looks for words too short for the index only when there is no other", async () => {
    await add({ id: "short", threadId: "t-short", subject: "Rete 5G", snippet: "Attiva", date: day(2026, 3, 1) });

    expect(await found([{ word: "5G" }])).toEqual(["short"]);
    expect(await found([{ word: "5G" }, { word: "vacanze" }])).toEqual(["none"]);
    expect(await found([])).toEqual([]);
    expect(await found([{ word: `"` }, { word: " " }])).toEqual([]);
  });

  it("does not fail on words that are FTS5 syntax, or on very many of them", async () => {
    const hostile = [`NEAR(a b)`, `"aperta`, "col:umn", "a*b^c", "x".repeat(50_000), "AND", "NOT", "{graffe}"];
    await expect(searchThreadsByWords(hostile.map((word) => ({ word, stem: word.slice(0, -1) })))).resolves.toEqual([]);
    const many = Array.from({ length: 500 }, (_, i) => ({ word: `parola${i}` }));
    await expect(searchThreadsByWords([...many, { word: "fattura" }])).resolves.toEqual([]);
    // The first words are the ones looked for.
    expect(await found([{ word: "vacanze" }, ...many])).toEqual(["none"]);
  });
});
