// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});
vi.mock("../gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("../gmail/sync", () => ({ storeGmailThread: vi.fn() }));

import { getDb } from "@/services/db/connection";
import { runMigrations } from "@/services/db/migrations";
import { getGmailClient } from "../gmail/tokenManager";
import { storeGmailThread } from "../gmail/sync";
import { addTestMail, openRealSqlite, type TestMail } from "@/test/realSqlite";
import type { Account } from "@/stores/accountStore";
import type { Thread } from "@/stores/threadStore";
import { runUnifiedSearch, toGmailQuery, type SearchUpdateDetails } from "./unifiedSearch";

/**
 * The two passes of a search against a real SQLite, with Gmail's side
 * faked: what Gmail is asked, how its hits and the local ones are put
 * together, and when partial matches are shown instead.
 */
let db: ReturnType<typeof openRealSqlite>["db"];
const listThreads = vi.fn();

const GMAIL: Account = { id: "g1", email: "g1@example.it", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api" };
const IMAP: Account = { id: "i1", email: "i1@example.it", displayName: null, avatarUrl: null, isActive: true, provider: "imap" };
const day = (year: number, month: number, date: number, hour = 12) => new Date(year, month - 1, date, hour).getTime();

/** A message in its own conversation, dated like the message. */
async function addThread(mail: TestMail) {
  await addTestMail(db, mail);
  await db.execute("UPDATE threads SET last_message_at = $1, message_count = 1 WHERE account_id = $2 AND id = $3", [
    mail.date,
    mail.accountId ?? "acc1",
    mail.threadId ?? `t-${mail.id}`,
  ]);
}

interface Update {
  ids: string[];
  pending: boolean;
  partial: boolean;
}

/** Runs a search to its end and gives back every update it published. */
function search(query: string, accounts: Account[]): Promise<Update[]> {
  return new Promise((resolve) => {
    const updates: Update[] = [];
    runUnifiedSearch(query, accounts, (threads: Thread[], pending: boolean, details: SearchUpdateDetails) => {
      updates.push({ ids: threads.map((t) => t.id), pending, partial: details.partial });
      if (!pending) resolve(updates);
    });
  });
}

const serverFinds = (...threadIds: string[]) => listThreads.mockResolvedValue({ threads: threadIds.map((id) => ({ id })) });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const opened = openRealSqlite();
  db = opened.db;
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  await runMigrations();
  vi.mocked(getGmailClient).mockResolvedValue({ listThreads } as unknown as Awaited<ReturnType<typeof getGmailClient>>);
  listThreads.mockResolvedValue({ threads: [] });
  vi.mocked(storeGmailThread).mockResolvedValue(undefined as never);
});

describe("toGmailQuery", () => {
  const seconds = (year: number, month: number, date: number) => new Date(year, month - 1, date).getTime() / 1000;

  it("writes dates as the seconds of the user's own midnight", () => {
    expect(toGmailQuery("fattura after:2026/12/22 before:2026/12/23")).toBe(
      `fattura after:${seconds(2026, 12, 22)} before:${seconds(2026, 12, 23)}`,
    );
    expect(toGmailQuery("AFTER:2026-03-01 from:rossi")).toBe(`after:${seconds(2026, 3, 1)} from:rossi`);
    expect(toGmailQuery("before: 2026/03/01")).toBe(`before:${seconds(2026, 3, 1)}`);
  });

  describe("wherever the user is", () => {
    const zone = process.env.TZ;
    afterEach(() => {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    });

    it.each([
      // Midnight of 22 December 2026, in winter time.
      ["Europe/Rome", Date.UTC(2026, 11, 21, 23) / 1000],
      ["America/Los_Angeles", Date.UTC(2026, 11, 22, 8) / 1000],
      ["Asia/Tokyo", Date.UTC(2026, 11, 21, 15) / 1000],
    ])("in %s", (name, midnight) => {
      process.env.TZ = name;
      // Not every runtime follows a time zone changed on the way: only then is there something to check.
      if (new Date(2026, 11, 22).getTime() / 1000 !== midnight) return;
      expect(toGmailQuery("after:2026/12/22")).toBe(`after:${midnight}`);
    });
  });

  it("leaves alone what is not a date the app understands, as the local search does", () => {
    for (const query of [
      "after:ieri",
      "after:2026/02/31",
      "before:1766358000",
      "newer_than:7d fattura",
      "fattura after:",
      "cosa è successo dopo il 2026/03/01",
    ]) {
      expect(toGmailQuery(query), query).toBe(query);
    }
  });

  it("writes the spaces of a label name as hyphens, as Gmail does", () => {
    expect(toGmailQuery(`label:"Fatture 2026" rossi`)).toBe("label:Fatture-2026 rossi");
    expect(toGmailQuery(`is:unread label:"Da  leggere poi"`)).toBe("is:unread label:Da-leggere-poi");
    expect(toGmailQuery("label:Lavoro")).toBe("label:Lavoro");
    expect(toGmailQuery(`label:"Lavoro"`)).toBe(`label:"Lavoro"`);
  });

  it("passes everything else on untouched", () => {
    const query = `"saldo finale" from:"Mario Rossi" to:anna subject:ordine has:attachment is:unread -promo OR in:sent`;
    expect(toGmailQuery(query)).toBe(query);
  });
});

describe("runUnifiedSearch", () => {
  it("asks Gmail for the same query, with dates and labels written its way", async () => {
    await search(`fattura label:"Fatture 2026" after:2026/12/22 before:2026/12/23`, [GMAIL]);

    expect(getGmailClient).toHaveBeenCalledWith("g1");
    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(listThreads).toHaveBeenCalledWith({
      q: `fattura label:Fatture-2026 after:${new Date(2026, 11, 22).getTime() / 1000} before:${new Date(2026, 11, 23).getTime() / 1000}`,
      maxResults: 50,
    });
  });

  it("shows the local results first, then those of the server with them, newest first", async () => {
    await addThread({ id: "old", accountId: "g1", subject: "Fattura di gennaio", date: day(2026, 1, 10) });
    await addThread({ id: "new", accountId: "g1", subject: "Fattura di marzo", date: day(2026, 3, 10) });
    // Known to the server only: its text is not on this computer.
    await addThread({ id: "body", accountId: "g1", subject: "Documenti", date: day(2026, 2, 10) });
    serverFinds("t-new", "t-body");

    const updates = await search("fattura", [GMAIL]);

    expect(updates).toEqual([
      { ids: ["t-new", "t-old"], pending: true, partial: false },
      { ids: ["t-new", "t-body", "t-old"], pending: false, partial: false },
    ]);
    expect(storeGmailThread).not.toHaveBeenCalled();
  });

  it("stores the conversations the server finds that are not here yet", async () => {
    serverFinds("t-far");
    vi.mocked(storeGmailThread).mockImplementation(async (_client, accountId, threadId) => {
      await addThread({ id: "far", accountId, threadId, subject: "Di tre anni fa", date: day(2023, 5, 1) });
      return undefined as never;
    });

    const updates = await search("contratto", [GMAIL]);

    expect(storeGmailThread).toHaveBeenCalledWith(expect.anything(), "g1", "t-far");
    expect(updates.at(-1)).toEqual({ ids: ["t-far"], pending: false, partial: false });
  });

  describe("when no message here has every word", () => {
    beforeEach(async () => {
      await addThread({ id: "c", accountId: "g1", subject: "Contratto telefonico", date: day(2026, 3, 3) });
      await addThread({ id: "a", accountId: "g1", subject: "Affitto di maggio", date: day(2026, 3, 2) });
      // The oldest, and the one with most of the words.
      await addThread({ id: "g", accountId: "g1", subject: "Garage: contratto di affitto", date: day(2026, 1, 1) });
      await addThread({ id: "x", accountId: "g1", subject: "Tutt'altro", date: day(2026, 3, 9) });
    });

    it("does not mix messages that have one of the words with the server's precise results", async () => {
      await addThread({ id: "server", accountId: "g1", subject: "Riepilogo", date: day(2026, 2, 2) });
      serverFinds("t-server");

      const updates = await search("contratto affitto garage idraulico", [GMAIL]);

      expect(updates).toEqual([
        { ids: [], pending: true, partial: false },
        { ids: ["t-server"], pending: false, partial: false },
      ]);
    });

    it("shows the partial matches only once the server has found nothing either, best first, and says so", async () => {
      const updates = await search("contratto affitto garage idraulico", [GMAIL]);

      expect(updates).toHaveLength(2);
      expect(updates[0]).toEqual({ ids: [], pending: true, partial: false });
      expect(updates[1]?.pending).toBe(false);
      expect(updates[1]?.partial).toBe(true);
      // By how well they match, not by date: the oldest has three of the words.
      expect(updates[1]?.ids[0]).toBe("t-g");
      expect([...(updates[1]?.ids ?? [])].sort()).toEqual(["t-a", "t-c", "t-g"]);
    });

    it("does the same when the server cannot be asked", async () => {
      listThreads.mockRejectedValue(new Error("offline"));

      const updates = await search("contratto affitto garage idraulico", [GMAIL]);

      expect(updates.at(-1)?.partial).toBe(true);
      expect(updates.at(-1)?.ids[0]).toBe("t-g");
    });

    it("shows them at once for accounts that have no server search", async () => {
      await addThread({ id: "i", accountId: "i1", subject: "Garage e affitto", date: day(2026, 3, 5) });

      const updates = await search("contratto affitto garage idraulico", [IMAP]);

      expect(updates).toEqual([{ ids: ["t-i"], pending: false, partial: true }]);
      expect(listThreads).not.toHaveBeenCalled();
    });

    it("has no partial matches for a single word, or for an interpreted query whose operators select nothing", async () => {
      expect(await search("idraulico", [IMAP])).toEqual([{ ids: [], pending: false, partial: false }]);
      expect((await search("contratto affitto from:nessuno", [GMAIL])).at(-1)).toEqual({
        ids: [],
        pending: false,
        partial: false,
      });
    });

    it("says nothing about partial matches when every word is found", async () => {
      const updates = await search("contratto affitto garage", [GMAIL]);

      expect(updates.at(-1)).toEqual({ ids: ["t-g"], pending: false, partial: false });
    });
  });

  it("keeps to the accounts searched, also when they are several", async () => {
    await addThread({ id: "mine", accountId: "g1", subject: "Fattura", date: day(2026, 3, 1) });
    await addThread({ id: "pec", accountId: "i1", subject: "Fattura PEC", date: day(2026, 3, 2) });
    await addThread({ id: "other", accountId: "zz", subject: "Fattura altrui", date: day(2026, 3, 3) });

    const updates = await search("fattura", [GMAIL, IMAP]);

    expect(updates.at(-1)?.ids).toEqual(["t-pec", "t-mine"]);
  });

  it("publishes nothing more once cancelled", async () => {
    await addThread({ id: "one", accountId: "g1", subject: "Fattura", date: day(2026, 3, 1) });
    let release: (value: { threads: { id: string }[] }) => void = () => {};
    listThreads.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const updates: boolean[] = [];

    const cancel = await new Promise<() => void>((resolve) => {
      const stop = runUnifiedSearch("fattura", [GMAIL], (_threads, pending) => {
        updates.push(pending);
        resolve(stop);
      });
    });
    cancel();
    release({ threads: [{ id: "t-one" }] });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(updates).toEqual([true]);
  });
});
