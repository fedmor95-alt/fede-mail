import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("./mailboxRetrieval", () => ({ retrieveForQuestion: vi.fn() }));
vi.mock("./aiService", () => ({ askInbox: vi.fn() }));
vi.mock("./router", () => ({ requireUsableLine: vi.fn() }));
vi.mock("@/services/db/messages", () => ({ getMessagesByIds: vi.fn() }));
vi.mock("@/services/messageBodies", () => ({ ensureBodies: vi.fn() }));

import { askMyInbox } from "./askInbox";
import { retrieveForQuestion, type RetrievedThread } from "./mailboxRetrieval";
import { getMessagesByIds, type DbMessage } from "@/services/db/messages";
import { ensureBodies } from "@/services/messageBodies";
import { askInbox } from "./aiService";
import { requireUsableLine } from "./router";
import { AiError } from "./errors";
import type { MailExcerpt } from "./context";
import { createMockDbMessage } from "@/test/mocks";

const HEADER = "[Message ID: m7]\nFrom: Corriere <info@corriere.example>\nDate: 2026-03-10\nSubject: Spedizione ordine";

function sentExcerpts(call = 0): MailExcerpt[] {
  return vi.mocked(askInbox).mock.calls[call]![2] as MailExcerpt[];
}

function found(overrides: Partial<RetrievedThread> = {}): RetrievedThread {
  return {
    accountId: "acc1",
    threadId: "t7",
    messageId: "m7",
    subject: "Spedizione ordine",
    from: "Corriere <info@corriere.example>",
    date: new Date(2026, 2, 10).getTime(),
    excerpt: "La consegna è prevista il 12 marzo",
    ...overrides,
  };
}

function retrieves(threads: RetrievedThread[], usedQuery = "pacco") {
  vi.mocked(retrieveForQuestion).mockResolvedValue({ threads, usedQuery });
}

beforeEach(() => {
  vi.clearAllMocks();
  retrieves([found()]);
  vi.mocked(askInbox).mockResolvedValue("Arriva il 12 marzo [m7].");
  vi.mocked(getMessagesByIds).mockResolvedValue([]);
  vi.mocked(ensureBodies).mockImplementation(async (messages: DbMessage[]) => messages);
});

describe("askMyInbox", () => {
  // Otherwise who has no account yet is told that no mail matches.
  it("says that nothing could answer before looking for mail", async () => {
    vi.mocked(requireUsableLine).mockRejectedValueOnce(new AiError("NOT_CONFIGURED"));

    await expect(askMyInbox("Quando arriva il pacco?", "acc1")).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    expect(retrieveForQuestion).not.toHaveBeenCalled();
  });
  it("looks the question up in the account's mail, with the interpretation of the question", async () => {
    const controller = new AbortController();
    await askMyInbox("Quando arriva il pacco di Amazon?", "acc1", { signal: controller.signal });

    // The whole question: the retrieval picks its words and asks for its meaning.
    expect(retrieveForQuestion).toHaveBeenCalledWith("Quando arriva il pacco di Amazon?", "acc1", {
      signal: controller.signal,
      limit: 15,
      interpret: true,
    });
  });

  it("gives the model the text of the matching messages and returns its answer with the sources", async () => {
    vi.mocked(getMessagesByIds).mockResolvedValue([
      createMockDbMessage({
        id: "m7",
        account_id: "acc1",
        subject: "Spedizione ordine",
        snippet: "La consegna è prevista il 12 marzo",
        body_text:
          "La consegna è prevista il 12 marzo.\nIl codice per il ritiro è 4471.\n\nOn 9 Mar 2026, Mario wrote:\n> Quando arriva?",
      }),
    ]);

    const result = await askMyInbox("Qual è il codice per il ritiro?", "acc1");

    expect(result).toEqual({
      answer: "Arriva il 12 marzo [m7].",
      sourceMessages: [
        {
          messageId: "m7",
          accountId: "acc1",
          threadId: "t7",
          subject: "Spedizione ordine",
          from: "Corriere <info@corriere.example>",
          date: new Date(2026, 2, 10).getTime(),
        },
      ],
      aiGenerated: true,
    });
    const [question, accountId] = vi.mocked(askInbox).mock.calls[0]!;
    expect(question).toBe("Qual è il codice per il ritiro?");
    expect(accountId).toBe("acc1");
    expect(getMessagesByIds).toHaveBeenCalledWith("acc1", ["m7"]);
    // What is only in the message's text, not in its preview, reaches the model; the quoted history does not.
    expect(sentExcerpts()).toEqual([
      { header: HEADER, text: "La consegna è prevista il 12 marzo.\nIl codice per il ritiro è 4471." },
    ]);
  });

  it("downloads the text of messages that were never opened", async () => {
    const unopened = createMockDbMessage({ id: "m7", account_id: "acc1", body_text: null, body_cached: 0 });
    vi.mocked(getMessagesByIds).mockResolvedValue([unopened]);
    vi.mocked(ensureBodies).mockResolvedValue([{ ...unopened, body_text: "Il codice è 4471.", body_cached: 1 }]);

    await askMyInbox("codice ritiro", "acc1");

    expect(ensureBodies).toHaveBeenCalledWith([unopened]);
    expect(sentExcerpts()[0]?.text).toBe("Il codice è 4471.");
  });

  it("falls back to the excerpt of the search when a message's text cannot be had", async () => {
    // Not in the database any more.
    await askMyInbox("pacco", "acc1");
    expect(sentExcerpts(0)).toEqual([{ header: HEADER, text: "La consegna è prevista il 12 marzo" }]);

    // The lookup itself fails.
    vi.mocked(getMessagesByIds).mockRejectedValue(new Error("db busy"));
    await askMyInbox("pacco", "acc1");
    expect(sentExcerpts(1)).toEqual([{ header: HEADER, text: "La consegna è prevista il 12 marzo" }]);
  });

  it("keeps the order of the retrieval and reads each account's messages from that account", async () => {
    retrieves([
      found(),
      found({ messageId: "m8", threadId: "t8", accountId: "acc2", from: "", subject: "", excerpt: "" }),
      found({ messageId: "m9", threadId: "t9" }),
    ]);
    vi.mocked(getMessagesByIds).mockImplementation(async (accountId: string, ids: string[]) =>
      ids.map((id) => createMockDbMessage({ id, account_id: accountId, body_text: `testo di ${id} in ${accountId}` })),
    );

    const result = await askMyInbox("pacco", "acc1");

    expect(getMessagesByIds).toHaveBeenCalledWith("acc1", ["m7", "m9"]);
    expect(getMessagesByIds).toHaveBeenCalledWith("acc2", ["m8"]);
    const excerpts = sentExcerpts();
    expect(excerpts.map((e) => e.text)).toEqual(["testo di m7 in acc1", "testo di m8 in acc2", "testo di m9 in acc1"]);
    expect(excerpts[1]?.header).toContain("From: unknown\n");
    expect(excerpts[1]?.header).toContain("Subject: (no subject)");
    expect(result.sourceMessages.map((s) => `${s.accountId}/${s.threadId}/${s.messageId}`)).toEqual([
      "acc1/t7/m7",
      "acc2/t8/m8",
      "acc1/t9/m9",
    ]);
  });

  it("answers in Italian, without a model, when the question has no usable words", async () => {
    retrieves([], "");

    const result = await askMyInbox("che cosa?", "acc1");

    expect(result).toEqual({
      answer: "Non ho capito la domanda. Prova a scriverla in un altro modo.",
      sourceMessages: [],
      aiGenerated: false,
    });
    expect(askInbox).not.toHaveBeenCalled();
  });

  it("answers in Italian, without a model, when no mail matches", async () => {
    retrieves([], "fattura idraulico");

    const result = await askMyInbox("fattura idraulico", "acc1");

    expect(result).toEqual({
      answer: "Non ho trovato email che parlano di questo. Prova con altre parole.",
      sourceMessages: [],
      aiGenerated: false,
    });
    expect(askInbox).not.toHaveBeenCalled();
  });

  it("passes options on and lets failures through", async () => {
    const controller = new AbortController();
    await askMyInbox("pacco", "acc1", { signal: controller.signal });
    expect(vi.mocked(askInbox).mock.calls[0]![3]).toEqual({ signal: controller.signal });

    vi.mocked(askInbox).mockRejectedValue(new AiError("RATE_LIMITED"));
    await expect(askMyInbox("pacco", "acc1")).rejects.toMatchObject({ code: "RATE_LIMITED" });

    vi.mocked(retrieveForQuestion).mockRejectedValue(new AiError("ABORTED"));
    await expect(askMyInbox("pacco", "acc1")).rejects.toMatchObject({ code: "ABORTED" });
  });
});
