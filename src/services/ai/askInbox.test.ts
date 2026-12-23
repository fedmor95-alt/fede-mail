import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/search", () => ({ searchMessages: vi.fn() }));
vi.mock("./aiService", () => ({ askInbox: vi.fn() }));

import { askMyInbox } from "./askInbox";
import { searchMessages, type SearchResult } from "@/services/db/search";
import { askInbox } from "./aiService";
import { AiError } from "./errors";

function hit(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    message_id: "m7",
    account_id: "acc1",
    thread_id: "t7",
    subject: "Spedizione ordine",
    from_name: "Corriere",
    from_address: "info@corriere.example",
    snippet: "La consegna è prevista il 12 marzo",
    date: new Date(2026, 2, 10).getTime(),
    rank: 1,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(searchMessages).mockResolvedValue([hit()]);
  vi.mocked(askInbox).mockResolvedValue("Arriva il 12 marzo [m7].");
});

describe("askMyInbox", () => {
  it("searches with the words that matter, in Italian too", async () => {
    await askMyInbox("Quando arriva il pacco di Amazon?", "acc1");
    expect(searchMessages).toHaveBeenCalledWith("pacco Amazon", "acc1", 15);

    await askMyInbox("What did Anna say about the invoice?", "acc1");
    expect(searchMessages).toHaveBeenLastCalledWith("Anna say invoice", "acc1", 15);
  });

  it("gives the model the matching messages and returns its answer with the sources", async () => {
    const result = await askMyInbox("Quando arriva il pacco?", "acc1");

    expect(result).toEqual({ answer: "Arriva il 12 marzo [m7].", sourceMessages: [hit()], aiGenerated: true });
    const [question, accountId, context] = vi.mocked(askInbox).mock.calls[0]!;
    expect(question).toBe("Quando arriva il pacco?");
    expect(accountId).toBe("acc1");
    expect(context).toBe(
      "[Message ID: m7]\nFrom: Corriere <info@corriere.example>\nDate: 2026-03-10\nSubject: Spedizione ordine\nPreview: La consegna è prevista il 12 marzo",
    );
  });

  it("separates several messages", async () => {
    vi.mocked(searchMessages).mockResolvedValue([hit(), hit({ message_id: "m8", from_name: null, subject: null })]);

    await askMyInbox("pacco", "acc1");

    const context = vi.mocked(askInbox).mock.calls[0]![2];
    expect(context.split("\n---\n")).toHaveLength(2);
    expect(context).toContain("From: info@corriere.example\n");
    expect(context).toContain("Subject: (no subject)");
  });

  it("answers in Italian, without a model, when the question has no usable words", async () => {
    const result = await askMyInbox("che cosa?", "acc1");

    expect(result.answer).toBe("Non ho capito la domanda. Prova a scriverla in un altro modo.");
    expect(result.aiGenerated).toBe(false);
    expect(searchMessages).not.toHaveBeenCalled();
    expect(askInbox).not.toHaveBeenCalled();
  });

  it("answers in Italian, without a model, when no mail matches", async () => {
    vi.mocked(searchMessages).mockResolvedValue([]);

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
  });
});
