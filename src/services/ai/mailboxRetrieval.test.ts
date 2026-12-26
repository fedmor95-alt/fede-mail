// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});
vi.mock("@/services/search/naturalQuery", () => ({
  interpretQuery: vi.fn(),
  loadQueryContext: vi.fn(),
}));

import { getDb } from "@/services/db/connection";
import { runMigrations } from "@/services/db/migrations";
import { interpretQuery, loadQueryContext } from "@/services/search/naturalQuery";
import { addTestMail, openRealSqlite, type TestMail } from "@/test/realSqlite";
import { AiError } from "./errors";
import { EXCERPT_CHARS, excerptAround, retrieveForQuestion, searchStem } from "./mailboxRetrieval";

/**
 * The retrieval against a real SQLite: which conversations it finds for a
 * question, in which order, and what it shows of each. Only the model
 * (the interpretation of the question) is faked.
 */
let db: ReturnType<typeof openRealSqlite>["db"];

const add = (mail: TestMail) => addTestMail(db, mail);
const day = (year: number, month: number, date: number, hour = 12) => new Date(year, month - 1, date, hour).getTime();
const NOW = new Date(2026, 11, 23, 10, 0);
const CTX = { now: NOW, labels: ["Lavoro"], accountEmails: ["acc1@example.com"] };

async function threadIds(question: string, accountId: string | null = "acc1", opts = {}) {
  return (await retrieveForQuestion(question, accountId, opts)).threads.map((t) => t.threadId);
}

// Every test builds the whole database: on a busy computer that alone can take seconds.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const opened = openRealSqlite();
  db = opened.db;
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(loadQueryContext).mockResolvedValue(CTX);
  vi.mocked(interpretQuery).mockResolvedValue(null);
  await runMigrations();

  await add({
    id: "m-pacco",
    threadId: "t-pacco",
    fromName: "Corriere Espresso",
    fromAddress: "info@corriere.example",
    subject: "Il tuo pacco Amazon è in consegna",
    snippet: "Il pacco arriva domani",
    body: "Gentile cliente, il tuo pacco Amazon arriva domani tra le 9 e le 13. Il codice per il ritiro è 4471.",
    date: day(2026, 12, 20),
  });
  await add({
    id: "m-amazon-ordine",
    threadId: "t-ordine",
    fromName: "Amazon",
    fromAddress: "ordini@amazon.example",
    subject: "Conferma dell'ordine",
    snippet: "Grazie per il tuo ordine su Amazon",
    date: day(2026, 12, 18),
  });
  await add({
    id: "m-fattura-rossi",
    threadId: "t-fattura",
    fromName: "Mario Rossi",
    fromAddress: "mario@rossi.example",
    subject: "Fattura di novembre",
    snippet: "In allegato la fattura",
    body: "Buongiorno, in allegato la fattura di novembre. Il totale è 1.250 euro, da saldare entro il 15 dicembre.",
    date: day(2026, 12, 1),
  });
  await add({
    id: "m-vacanze",
    threadId: "t-vacanze",
    fromName: "Luca",
    fromAddress: "luca@example.com",
    subject: "Vacanze di Natale",
    snippet: "Partiamo il 27?",
    date: day(2026, 12, 15),
  });
});

describe("retrieveForQuestion", () => {
  it("finds the mail a whole question is about, though no message has all its words", async () => {
    const result = await retrieveForQuestion("Quando arriva il pacco di Amazon?", "acc1");

    // Both words: first. One of them: after. The rest: not at all.
    expect(result.threads.map((t) => t.threadId)).toEqual(["t-pacco", "t-ordine"]);
    expect(result.usedQuery).toBe("pacco Amazon");
    expect(interpretQuery).not.toHaveBeenCalled();
  });

  it("works the same for a question in English", async () => {
    await add({
      id: "m-invoice",
      threadId: "t-invoice",
      fromName: "Anna",
      fromAddress: "anna@example.com",
      subject: "Invoice for October",
      snippet: "Please find the invoice attached",
      date: day(2026, 11, 3),
    });

    const result = await retrieveForQuestion("What did Anna say about the invoice?", "acc1");

    expect(result.threads[0]?.threadId).toBe("t-invoice");
    expect(result.usedQuery).toBe("Anna say invoice");
  });

  it("finds a word in its other forms: the singular for a plural, and the other way round", async () => {
    // "fatture" asked, "Fattura" written.
    expect(await threadIds("dove sono le fatture?", "acc1")).toEqual(["t-fattura"]);
    // "pagamenti" asked, "pagamento" written.
    await add({ id: "m-pag", threadId: "t-pag", subject: "Sollecito di pagamento", snippet: "Il pagamento è scaduto", date: day(2026, 12, 3) });
    expect(await threadIds("i pagamenti in sospeso", "acc1")).toEqual(["t-pag"]);
    // The words searched are reported as they were asked.
    expect((await retrieveForQuestion("dove sono le fatture?", "acc1")).usedQuery).toBe("fatture");
  });

  it("describes each conversation by its best message", async () => {
    const [first] = (await retrieveForQuestion("codice ritiro pacco", "acc1")).threads;

    expect(first).toEqual({
      accountId: "acc1",
      threadId: "t-pacco",
      messageId: "m-pacco",
      subject: "Il tuo pacco Amazon è in consegna",
      from: "Corriere Espresso <info@corriere.example>",
      date: day(2026, 12, 20),
      // The text stored on this computer, not only the preview.
      excerpt: "Gentile cliente, il tuo pacco Amazon arriva domani tra le 9 e le 13. Il codice per il ritiro è 4471.",
    });
  });

  it("falls back to the preview for a message whose text was never downloaded", async () => {
    const result = await retrieveForQuestion("ordine amazon", "acc1");

    expect(result.threads.find((t) => t.threadId === "t-ordine")?.excerpt).toBe("Grazie per il tuo ordine su Amazon");
    expect(result.threads.find((t) => t.threadId === "t-ordine")?.from).toBe("Amazon <ordini@amazon.example>");
  });

  it("gives one entry per conversation, however many of its messages match", async () => {
    await add({
      id: "m-pacco-2",
      threadId: "t-pacco",
      fromName: "Corriere Espresso",
      fromAddress: "info@corriere.example",
      subject: "Re: Il tuo pacco Amazon è in consegna",
      snippet: "Il pacco Amazon è stato consegnato",
      date: day(2026, 12, 21),
    });
    await add({
      id: "m-pacco-3",
      threadId: "t-pacco",
      fromAddress: "io@example.com",
      subject: "Re: Il tuo pacco Amazon è in consegna",
      snippet: "Grazie, pacco ricevuto",
      date: day(2026, 12, 22),
    });

    const result = await retrieveForQuestion("pacco amazon", "acc1");

    expect(result.threads.map((t) => t.threadId)).toEqual(["t-pacco", "t-ordine"]);
    expect(result.threads.filter((t) => t.threadId === "t-pacco")).toHaveLength(1);
  });

  it("keeps apart conversations of different accounts that share an id", async () => {
    await add({
      id: "m-pacco",
      accountId: "acc2",
      threadId: "t-pacco",
      fromAddress: "altro@example.com",
      subject: "Pacco Amazon per l'ufficio",
      snippet: "Un altro pacco Amazon",
      date: day(2026, 12, 19),
    });

    const all = await retrieveForQuestion("pacco amazon", null);
    expect(all.threads.filter((t) => t.threadId === "t-pacco").map((t) => t.accountId).sort()).toEqual(["acc1", "acc2"]);

    const one = await retrieveForQuestion("pacco amazon", "acc2");
    expect(one.threads.map((t) => `${t.accountId}/${t.threadId}`)).toEqual(["acc2/t-pacco"]);
  });

  it("respects the limit", async () => {
    for (let i = 0; i < 20; i++) {
      await add({ id: `m-news-${i}`, threadId: `t-news-${i}`, subject: `Newsletter numero ${i}`, date: day(2026, 11, 1 + i) });
    }

    expect(await threadIds("newsletter", "acc1")).toHaveLength(12);
    expect(await threadIds("newsletter", "acc1", { limit: 3 })).toHaveLength(3);
    expect(await threadIds("newsletter", "acc1", { limit: 0 })).toHaveLength(1);
    expect(await threadIds("newsletter", "acc1", { limit: 500 })).toHaveLength(20);
  });

  it("returns nothing, and an empty query, for a question without a usable word", async () => {
    expect(await retrieveForQuestion("che cosa?", "acc1")).toEqual({ threads: [], usedQuery: "" });
  });

  it("returns nothing, and the words it tried, when no mail matches", async () => {
    expect(await retrieveForQuestion("bolletta idraulico", "acc1")).toEqual({ threads: [], usedQuery: "bolletta idraulico" });
  });

  it("returns nothing for a question that is only punctuation", async () => {
    for (const question of ["??", "...", ":)", "« »"]) {
      expect(await retrieveForQuestion(question, "acc1"), question).toEqual({ threads: [], usedQuery: "" });
    }
  });

  describe("among mails that match equally well", () => {
    const BILLS = 30;
    /** The same bill every month from January 2024, stored in the given order. */
    async function addBills(order: number[]) {
      for (const n of order) {
        await add({
          id: `m-luce-${n}`,
          threadId: `t-luce-${n}`,
          fromName: "Energia Chiara",
          fromAddress: "bollette@energia.example",
          subject: "La tua bolletta della luce",
          snippet: "La bolletta è disponibile",
          // Texts of different lengths: the order must not depend on them.
          body: `La bolletta della luce è disponibile. ${"Grazie. ".repeat(n % 7)}`,
          date: day(2024, 1 + n, 10),
        });
      }
    }
    const months = Array.from({ length: BILLS }, (_, n) => n);
    const newest15 = Array.from({ length: 15 }, (_, i) => `t-luce-${BILLS - 1 - i}`);

    it("gives the newest, whatever the order they were stored in", async () => {
      await addBills(months);
      expect(await threadIds("Quando scade la bolletta della luce?", "acc1", { limit: 15 })).toEqual(newest15);
    });

    it("also when they were stored from the newest", async () => {
      await addBills([...months].reverse());
      expect(await threadIds("Quando scade l'ultima bolletta della luce?", "acc1", { limit: 15 })).toEqual(newest15);
    });

    it("also when the question was interpreted", async () => {
      await addBills(months);
      vi.mocked(interpretQuery).mockResolvedValue({ query: "bolletta luce", explanation: "Bollette della luce." });

      expect(
        await threadIds("Quando scade la bolletta della luce?", "acc1", { limit: 15, interpret: true }),
      ).toEqual(newest15);
    });
  });

  it("puts the word asked for before the look-alikes its stem also finds", async () => {
    for (let n = 1; n <= 14; n++) {
      await add({
        id: `m-francesca-${n}`,
        threadId: `t-francesca-${n}`,
        fromName: "Francesca Bianchi",
        fromAddress: "francesca@bianchi.example",
        subject: `Appunti ${n}`,
        snippet: "A presto, Francesca",
        date: day(2026, 12, n),
      });
    }
    await add({
      id: "m-franco",
      threadId: "t-franco",
      fromName: "Franco Verdi",
      fromAddress: "f.verdi@example.com",
      subject: "Preventivo",
      snippet: "Cordiali saluti, Franco Verdi",
      date: day(2026, 11, 2),
    });

    const found = await threadIds("Cosa mi ha scritto Franco?", "acc1", { limit: 12 });

    // The only mail from Franco, though it is the oldest of all.
    expect(found[0]).toBe("t-franco");
    expect(found).toHaveLength(12);
    // The other form of the name is still found, after it.
    expect(found.slice(1).every((id) => id.startsWith("t-francesca-"))).toBe(true);
    // And the other way round: Francesca's mail is not hidden by Franco's.
    expect((await threadIds("le mail di Francesca", "acc1", { limit: 3 })).every((id) => id.startsWith("t-francesca-"))).toBe(true);
  });

  it("does not let one long conversation take the place of all the others", async () => {
    for (let n = 0; n < 90; n++) {
      await add({
        id: `m-big-${n}`,
        threadId: "t-big",
        fromName: "Mario Rossi",
        fromAddress: "mario@rossi.example",
        subject: "Re: Fattura Rossi",
        snippet: "Sulla fattura di Rossi",
        date: day(2026, 6, 1) + n * 60_000,
      });
    }
    for (let n = 0; n < 6; n++) {
      await add({ id: `m-small-${n}`, threadId: `t-small-${n}`, subject: `Bonifico ${n}`, snippet: "Per Rossi", fromAddress: "banca@example.com", date: day(2026, 7, 1 + n) });
    }

    const found = await threadIds("fattura rossi", "acc1", { limit: 12 });

    // Both words: first (the newest of the two before), each once. Then the conversations with one word, from the newest.
    expect(found).toEqual([
      "t-fattura", "t-big", "t-small-5", "t-small-4", "t-small-3", "t-small-2", "t-small-1", "t-small-0",
    ]);

    // The same when it is the operators that find the long conversation.
    vi.mocked(interpretQuery).mockResolvedValue({ query: "from:rossi", explanation: "Messaggi di Rossi." });
    const interpreted = await retrieveForQuestion("che cosa dice Rossi?", "acc1", { limit: 12, interpret: true });
    expect(interpreted.threads.map((t) => t.threadId).slice(0, 2)).toEqual(["t-fattura", "t-big"]);
    // The long conversation is shown by its newest message.
    expect(interpreted.threads[1]?.messageId).toBe("m-big-89");
  });

  it("does not fail on a question far longer, or stranger, than anything asked", async () => {
    const questions = [
      `che cosa dice from:${"a".repeat(60_000)} sulla fattura?`,
      Array.from({ length: 1200 }, (_, i) => `${String.fromCharCode(0x4e00 + i)}x`).join(" "),
      Array.from({ length: 1200 }, (_, i) => `parola${i}`).join(" "),
      `NEAR(fattura rossi) "aperta col:umn a*b^c {x} % _ \\`,
    ];
    for (const question of questions) {
      await expect(retrieveForQuestion(question, "acc1")).resolves.toMatchObject({ threads: expect.any(Array) });
    }
    // What can be found in it still is.
    expect(await threadIds(`${questions[0]} pacco`, "acc1")).toContain("t-pacco");
  });

  describe("with the question interpreted by a model", () => {
    it("asks for the interpretation with the labels and addresses of the account searched", async () => {
      const controller = new AbortController();
      await retrieveForQuestion("cosa mi ha scritto Rossi a dicembre?", "acc1", { interpret: true, signal: controller.signal });

      expect(loadQueryContext).toHaveBeenCalledWith(["acc1"]);
      expect(interpretQuery).toHaveBeenCalledWith("cosa mi ha scritto Rossi a dicembre?", CTX, { signal: controller.signal });

      await retrieveForQuestion("cosa mi ha scritto Rossi a dicembre?", null, { interpret: true });
      expect(loadQueryContext).toHaveBeenLastCalledWith(null);
    });

    it("puts first what the operators and the words both find, then the operators alone, then the words alone", async () => {
      await add({
        id: "m-rossi-auguri",
        threadId: "t-auguri",
        fromName: "Mario Rossi",
        fromAddress: "mario@rossi.example",
        subject: "Auguri",
        snippet: "Buone feste a tutti",
        date: day(2026, 12, 22),
      });
      await add({
        id: "m-rossi-vecchia",
        threadId: "t-vecchia",
        fromName: "Mario Rossi",
        fromAddress: "mario@rossi.example",
        subject: "Fattura di marzo",
        snippet: "La fattura di marzo",
        date: day(2026, 3, 2),
      });
      await add({
        id: "m-altra-fattura",
        threadId: "t-altra",
        fromName: "Studio Bianchi",
        fromAddress: "studio@bianchi.example",
        subject: "Fattura n. 12",
        snippet: "Ecco la fattura",
        date: day(2026, 12, 10),
      });
      vi.mocked(interpretQuery).mockResolvedValue({
        query: "from:rossi after:2026/12/01",
        explanation: "Messaggi di Rossi da dicembre.",
      });

      const result = await retrieveForQuestion("le fatture di Rossi di dicembre", "acc1", { interpret: true });

      expect(result.usedQuery).toBe("from:rossi after:2026/12/01");
      const order = result.threads.map((t) => t.threadId);
      // From Rossi in December AND about invoices.
      expect(order[0]).toBe("t-fattura");
      // From Rossi in December, though no word of the question is in it.
      expect(order.indexOf("t-auguri")).toBeGreaterThan(-1);
      // The words alone: an invoice from somebody else, and Rossi's old one.
      expect(order.indexOf("t-auguri")).toBeLessThan(order.indexOf("t-altra"));
      expect(order.indexOf("t-auguri")).toBeLessThan(order.indexOf("t-vecchia"));
      expect(new Set(order).size).toBe(order.length);
    });

    it("lists what only the operators find from the newest", async () => {
      await add({ id: "m-b1", threadId: "t-b1", fromAddress: "banca@example.com", subject: "Estratto conto", date: day(2026, 12, 5) });
      await add({ id: "m-b2", threadId: "t-b2", fromAddress: "banca@example.com", subject: "Avviso", date: day(2026, 12, 19) });
      await add({ id: "m-b3", threadId: "t-b3", fromAddress: "banca@example.com", subject: "Bonifico", date: day(2026, 12, 12) });
      vi.mocked(interpretQuery).mockResolvedValue({ query: "from:banca@example.com", explanation: "Messaggi della banca." });

      // No word of the question is in those messages: only the sender says they belong.
      expect(await threadIds("novità dall'istituto?", "acc1", { interpret: true })).toEqual(["t-b2", "t-b3", "t-b1"]);
    });

    it("finds mail by date alone, for a question with no word to search for", async () => {
      vi.mocked(interpretQuery).mockResolvedValue({ query: "after:2026/12/19", explanation: "Messaggi dal 19 dicembre." });

      const result = await retrieveForQuestion("che cosa ho ricevuto?", "acc1", { interpret: true });

      expect(result.threads.map((t) => t.threadId)).toEqual(["t-pacco"]);
      expect(result.usedQuery).toBe("after:2026/12/19");
    });

    it("searches the words alone when the question cannot be interpreted", async () => {
      vi.mocked(interpretQuery).mockResolvedValue(null);

      const result = await retrieveForQuestion("pacco amazon", "acc1", { interpret: true });

      expect(result.threads.map((t) => t.threadId)).toEqual(["t-pacco", "t-ordine"]);
      expect(result.usedQuery).toBe("pacco amazon");
    });

    it("does not ask for an interpretation unless told to", async () => {
      await retrieveForQuestion("pacco amazon", "acc1");
      await retrieveForQuestion("pacco amazon", "acc1", { interpret: false });

      expect(interpretQuery).not.toHaveBeenCalled();
      expect(loadQueryContext).not.toHaveBeenCalled();
    });
  });

  describe("stopping and failing", () => {
    it("stops with ABORTED when asked to, before or during the search", async () => {
      const before = new AbortController();
      before.abort();
      await expect(retrieveForQuestion("pacco amazon", "acc1", { signal: before.signal })).rejects.toMatchObject({
        code: "ABORTED",
      });

      const during = new AbortController();
      vi.mocked(interpretQuery).mockImplementation(async () => {
        during.abort();
        return null;
      });
      const stopped = retrieveForQuestion("pacco amazon", "acc1", { signal: during.signal, interpret: true });
      await expect(stopped).rejects.toBeInstanceOf(AiError);
      await expect(stopped).rejects.toMatchObject({ code: "ABORTED" });
    });

    it("lets a failure of the local search through", async () => {
      vi.mocked(getDb).mockRejectedValue(new Error("database is locked"));

      await expect(retrieveForQuestion("pacco amazon", "acc1")).rejects.toThrow("database is locked");
    });
  });
});

describe("searchStem", () => {
  it("drops the last vowel of longer words only", () => {
    expect(searchStem("fatture")).toBe("fattur");
    expect(searchStem("Pagamento")).toBe("Pagament");
    expect(searchStem("invoice")).toBe("invoic");
    // Short words, names of five letters, words that end otherwise, accented endings.
    expect(searchStem("Rossi")).toBe("Rossi");
    expect(searchStem("pacco")).toBe("pacco");
    expect(searchStem("amazon")).toBe("amazon");
    expect(searchStem("società")).toBe("società");
    expect(searchStem("mario@rossi.it")).toBe("mario@rossi.it");
  });
});

describe("excerptAround", () => {
  const filler = (words: number, word = "parola") => Array.from({ length: words }, () => word).join(" ");

  it("returns a short text whole, on one line", () => {
    expect(excerptAround("Ciao,\n\n  come   stai?", ["stai"], 100)).toBe("Ciao, come stai?");
  });

  it("starts from the beginning when the words are near it", () => {
    const text = `Il codice è 4471. ${filler(200)}`;
    const excerpt = excerptAround(text, ["codice"], 120);

    expect(excerpt.startsWith("Il codice è 4471.")).toBe(true);
    expect(excerpt.endsWith(" …")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(120);
  });

  it("moves to where the first of the words is, cutting between words", () => {
    const text = `${filler(200)} il codice per il ritiro è 4471 ${filler(200, "altro")}`;
    const excerpt = excerptAround(text, ["ritiro", "CODICE"], 160);

    expect(excerpt).toContain("il codice per il ritiro è 4471");
    expect(excerpt.startsWith("… parola ")).toBe(true);
    expect(excerpt.endsWith(" altro …")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(160);
  });

  it("takes the beginning when none of the words is there, and treats them as plain text", () => {
    const text = `Inizio del messaggio. ${filler(200)}`;

    expect(excerptAround(text, ["assente", "(.*", ""], 100).startsWith("Inizio del messaggio.")).toBe(true);
    expect(excerptAround(text, [], 100).length).toBeLessThanOrEqual(100);
  });

  it("does not cut a character in half when there is no space to cut at", () => {
    const excerpt = excerptAround("😀".repeat(400), [], 101);

    expect(excerpt.length).toBeLessThanOrEqual(101);
    expect(excerpt.endsWith(" …")).toBe(true);
    // Whole emoji only: no lone half of a pair.
    expect(excerpt.slice(0, -2)).toMatch(/^(?:😀)+$/u);
  });

  it("keeps the excerpts of the retrieval within their size", async () => {
    await add({
      id: "m-lungo",
      threadId: "t-lungo",
      subject: "Verbale",
      snippet: "Verbale della riunione",
      body: `${filler(500)} il preventivo approvato è di 9.800 euro ${filler(500, "seguito")}`,
      date: day(2026, 12, 2),
    });

    const [thread] = (await retrieveForQuestion("preventivo approvato", "acc1")).threads;

    expect(thread?.excerpt).toContain("il preventivo approvato è di 9.800 euro");
    expect(thread?.excerpt.length).toBeLessThanOrEqual(EXCERPT_CHARS);
  });
});
