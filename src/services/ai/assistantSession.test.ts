import { describe, it, expect, beforeEach, vi } from "vitest";

const { answerAssistant, getAliasesForAccount } = vi.hoisted(() => ({
  answerAssistant: vi.fn(),
  getAliasesForAccount: vi.fn(),
}));

vi.mock("./assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./assistant")>()),
  answerAssistant,
}));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(), setSetting: vi.fn().mockResolvedValue(undefined) }));

import { useAccountStore } from "@/stores/accountStore";
import { assistantChatKey, assistantTurns, resetAssistantStore, useAssistantStore } from "@/stores/assistantStore";
import { createMockDbMessage } from "@/test/mocks";
import type { AssistantAnswer, AssistantCallOptions, AssistantRequest, AssistantSource } from "./assistant";
import { AiError } from "./errors";
import {
  askAssistant,
  isAssistantBusy,
  loadAssistantUser,
  regenerateAssistant,
  resetAssistantSessions,
  stopAssistant,
} from "./assistantSession";

const CHAT = { accountId: "acc-1", threadId: "t-1" };
const KEY = assistantChatKey("acc-1", "t-1");
const turns = (key = KEY) => assistantTurns(useAssistantStore.getState(), key);

function answer(over: Partial<AssistantAnswer> = {}): AssistantAnswer {
  return {
    text: "Risposta.",
    intent: "answer",
    sources: [],
    cited: [],
    searchedMailbox: false,
    servedBy: { label: "Claude", model: "m-1" },
    fallbackNote: null,
    ...over,
  };
}

/** A request that stays open until the test settles it. */
function pending() {
  let resolve!: (value: AssistantAnswer) => void;
  let reject!: (err: unknown) => void;
  const calls: { req: AssistantRequest; options: AssistantCallOptions }[] = [];
  answerAssistant.mockImplementation((req: AssistantRequest, options: AssistantCallOptions) => {
    calls.push({ req, options });
    return new Promise<AssistantAnswer>((res, rej) => {
      resolve = res;
      reject = rej;
      options.signal?.addEventListener("abort", () => rej(new AiError("ABORTED")));
    });
  });
  return { calls, resolve: (value: AssistantAnswer) => resolve(value), reject: (err: unknown) => reject(err) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const SOURCE: AssistantSource = {
  n: 1,
  accountId: "acc-1",
  threadId: "t-9",
  messageId: "m-9",
  subject: "Fattura",
  from: "Giulia",
  date: 1,
  excerpt: "…",
};

beforeEach(() => {
  vi.clearAllMocks();
  resetAssistantSessions();
  resetAssistantStore();
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico Rossi", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
  getAliasesForAccount.mockResolvedValue([]);
  answerAssistant.mockResolvedValue(answer());
});

describe("who the user is", () => {
  it("is the account's name with every address it writes from, each once", async () => {
    getAliasesForAccount.mockResolvedValue([
      { email: "Federico@Example.com" },
      { email: "info@example.com" },
      { email: "" },
    ]);
    expect(await loadAssistantUser("acc-1")).toEqual({
      name: "Federico Rossi",
      addresses: ["federico@example.com", "info@example.com"],
    });
  });

  it("makes do with the account's own address when the others cannot be read", async () => {
    getAliasesForAccount.mockRejectedValue(new Error("db closed"));
    expect(await loadAssistantUser("acc-1")).toEqual({ name: "Federico Rossi", addresses: ["federico@example.com"] });
    expect(await loadAssistantUser("acc-unknown")).toEqual({ name: null, addresses: [] });
  });
});

describe("asking", () => {
  it("shows the turn at once and fills it as the answer arrives", async () => {
    const request = pending();
    const messages = [createMockDbMessage()];
    const done = askAssistant({ ...CHAT, messages }, "  Riassumi  ");

    expect(turns()).toHaveLength(1);
    expect(turns()[0]).toMatchObject({ question: "Riassumi", status: "working", answer: "" });
    expect(isAssistantBusy(CHAT)).toBe(true);
    await flush();

    const { req, options } = request.calls[0]!;
    expect(req).toMatchObject({
      question: "Riassumi",
      accountId: "acc-1",
      threadId: "t-1",
      messages,
      history: [],
      intent: "answer",
      user: { name: "Federico Rossi", addresses: ["federico@example.com"] },
    });

    options.onPhase?.("reading");
    expect(turns()[0]?.phase).toBe("reading");
    options.onPhase?.("writing");
    options.onDelta?.("Giulia ");
    options.onDelta?.("manda");
    expect(turns()[0]).toMatchObject({ answer: "Giulia manda", phase: "writing", status: "working" });

    // Another model takes over: what was shown is discarded.
    options.onRestart?.();
    expect(turns()[0]?.answer).toBe("");
    options.onDelta?.("Giulia manda un preventivo [1].");

    // Sources read again from an earlier answer are shown, but they are not a search.
    options.onSources?.([SOURCE], false);
    expect(turns()[0]).toMatchObject({ sources: [SOURCE], searchedMailbox: false });
    options.onSources?.([SOURCE], true);
    expect(turns()[0]).toMatchObject({ sources: [SOURCE], searchedMailbox: true });

    request.resolve(
      answer({ text: "Giulia manda un preventivo [1].", sources: [SOURCE], cited: [1], searchedMailbox: true, fallbackNote: "Ha risposto Claude." }),
    );
    await done;

    expect(turns()[0]).toMatchObject({
      status: "done",
      phase: null,
      answer: "Giulia manda un preventivo [1].",
      sources: [SOURCE],
      cited: [1],
      searchedMailbox: true,
      servedBy: { label: "Claude", model: "m-1" },
      fallbackNote: "Ha risposto Claude.",
      error: null,
    });
    expect(isAssistantBusy(CHAT)).toBe(false);
  });

  it("sends the answered turns as the chat so far, not the failed or stopped ones", async () => {
    answerAssistant.mockResolvedValueOnce(answer({ text: "Uno.", sources: [SOURCE], searchedMailbox: true }));
    await askAssistant(CHAT, "Prima");
    answerAssistant.mockRejectedValueOnce(new AiError("TIMEOUT"));
    await askAssistant(CHAT, "Seconda");
    await askAssistant(CHAT, "Terza");

    expect(turns().map((t) => t.status)).toEqual(["done", "error", "done"]);
    const req = answerAssistant.mock.calls[2]?.[0] as AssistantRequest;
    // With its sources and whether the mailbox was searched: a follow-up is read against both.
    expect(req.history).toEqual([{ question: "Prima", answer: "Uno.", sources: [SOURCE], searchedMailbox: true }]);
  });

  it("decides whether a reply is being written, also from the turn before", async () => {
    answerAssistant.mockResolvedValue(answer({ intent: "draft", text: "Gentile Giulia…" }));
    await askAssistant(CHAT, "Prepara una risposta");
    await askAssistant(CHAT, "più corta");
    expect(turns().map((t) => t.intent)).toEqual(["draft", "draft"]);
    expect((answerAssistant.mock.calls[1]?.[0] as AssistantRequest).intent).toBe("draft");

    answerAssistant.mockResolvedValue(answer());
    await askAssistant(CHAT, "Quando scade il preventivo?");
    expect(turns()[2]?.intent).toBe("answer");
  });

  it("never writes a reply in the chat about the mailbox", async () => {
    const mailbox = { accountId: "acc-1", threadId: null };
    await askAssistant(mailbox, "Prepara una risposta", { intent: "draft" });
    expect((answerAssistant.mock.calls[0]?.[0] as AssistantRequest).intent).toBe("answer");
    expect(turns(assistantChatKey("acc-1", null))).toHaveLength(1);
    expect(turns()).toHaveLength(0);
  });

  it("asks one thing at a time in a chat, but chats do not wait for each other", async () => {
    const request = pending();
    const first = askAssistant(CHAT, "Uno");
    await askAssistant(CHAT, "Due");
    expect(turns().map((t) => t.question)).toEqual(["Uno"]);

    const other = { accountId: "acc-1", threadId: "t-2" };
    const second = askAssistant(other, "Tre");
    await flush();
    expect(request.calls).toHaveLength(2);
    expect(isAssistantBusy(other)).toBe(true);

    stopAssistant(CHAT);
    stopAssistant(other);
    await Promise.all([first, second]);
  });

  it("ignores an empty question", async () => {
    await askAssistant(CHAT, "   ");
    expect(turns()).toEqual([]);
    expect(answerAssistant).not.toHaveBeenCalled();
  });

  it("shows a failure as an Italian sentence on the turn, never the raw error", async () => {
    answerAssistant.mockRejectedValueOnce(new AiError("RATE_LIMITED"));
    await askAssistant(CHAT, "Riassumi");
    expect(turns()[0]).toMatchObject({
      status: "error",
      error: "Troppe richieste in poco tempo. Riprova tra un minuto.",
      answer: "",
      phase: null,
    });

    answerAssistant.mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'x')"));
    await askAssistant(CHAT, "Riassumi");
    const error = turns()[1]?.error ?? "";
    expect(error).not.toContain("Cannot read");
    expect(error.length).toBeGreaterThan(0);
    expect(isAssistantBusy(CHAT)).toBe(false);
  });
});

describe("stopping", () => {
  it("stops at once, keeps what had arrived and writes nothing more", async () => {
    const request = pending();
    const done = askAssistant(CHAT, "Riassumi");
    await flush();
    const { options } = request.calls[0]!;
    options.onPhase?.("writing");
    options.onDelta?.("Giulia manda");

    stopAssistant(CHAT);
    expect(options.signal?.aborted).toBe(true);
    expect(turns()[0]).toMatchObject({ status: "stopped", answer: "Giulia manda", phase: null });
    expect(isAssistantBusy(CHAT)).toBe(false);

    // A late piece of the answer changes nothing.
    options.onDelta?.(" un preventivo");
    options.onPhase?.("writing");
    await done;
    expect(turns()[0]).toMatchObject({ status: "stopped", answer: "Giulia manda", phase: null });
  });

  it("does not turn a stop into a finished answer when the model answers anyway", async () => {
    let resolve!: (value: AssistantAnswer) => void;
    answerAssistant.mockImplementation(() => new Promise<AssistantAnswer>((res) => (resolve = res)));
    const done = askAssistant(CHAT, "Riassumi");
    await flush();
    stopAssistant(CHAT);
    resolve(answer({ text: "Arrivata tardi." }));
    await done;
    expect(turns()[0]).toMatchObject({ status: "stopped", answer: "" });
  });

  it("can ask again right after a stop", async () => {
    const request = pending();
    const first = askAssistant(CHAT, "Uno");
    await flush();
    stopAssistant(CHAT);
    await first;

    answerAssistant.mockResolvedValue(answer({ text: "Due." }));
    await askAssistant(CHAT, "Due");
    expect(turns().map((t) => [t.question, t.status])).toEqual([
      ["Uno", "stopped"],
      ["Due", "done"],
    ]);
    expect(request.calls).toHaveLength(1);
  });

  it("does nothing when nothing is running", () => {
    stopAssistant(CHAT);
    expect(turns()).toEqual([]);
  });
});

describe("asking again", () => {
  it("replaces the last turn with a new answer to the same question", async () => {
    answerAssistant.mockResolvedValueOnce(answer({ text: "Uno." }));
    await askAssistant(CHAT, "Prima");
    answerAssistant.mockResolvedValueOnce(answer({ text: "Vecchia.", intent: "draft" }));
    await askAssistant(CHAT, "Prepara una risposta");
    const old = turns()[1]!;

    answerAssistant.mockResolvedValueOnce(answer({ text: "Nuova.", intent: "draft" }));
    await regenerateAssistant(CHAT);

    expect(turns().map((t) => [t.question, t.answer])).toEqual([
      ["Prima", "Uno."],
      ["Prepara una risposta", "Nuova."],
    ]);
    expect(turns()[1]?.id).not.toBe(old.id);
    const req = answerAssistant.mock.calls[2]?.[0] as AssistantRequest;
    expect(req.intent).toBe("draft");
    // The answer being replaced is not part of the chat sent along.
    expect(req.history).toEqual([{ question: "Prima", answer: "Uno.", sources: [], searchedMailbox: false }]);
  });

  it("retries a failed question", async () => {
    answerAssistant.mockRejectedValueOnce(new AiError("NETWORK_ERROR"));
    await askAssistant(CHAT, "Riassumi");
    expect(turns()[0]?.status).toBe("error");
    await regenerateAssistant(CHAT);
    expect(turns()).toHaveLength(1);
    expect(turns()[0]).toMatchObject({ status: "done", answer: "Risposta.", error: null });
  });

  it("does nothing while an answer is on its way, or in an empty chat", async () => {
    await regenerateAssistant(CHAT);
    expect(answerAssistant).not.toHaveBeenCalled();

    const request = pending();
    const done = askAssistant(CHAT, "Riassumi");
    await flush();
    await regenerateAssistant(CHAT);
    expect(request.calls).toHaveLength(1);
    expect(turns()).toHaveLength(1);
    stopAssistant(CHAT);
    await done;
  });
});

describe("moving to another conversation", () => {
  it("lets the answer finish in its own chat", async () => {
    const request = pending();
    const done = askAssistant(CHAT, "Riassumi");
    await flush();
    // The user opens another conversation and asks there too.
    const other = { accountId: "acc-1", threadId: "t-2" };
    answerAssistant.mockResolvedValueOnce(answer({ text: "Altra." }));
    request.calls[0]!.options.onDelta?.("Prima ");
    request.resolve(answer({ text: "Prima conversazione." }));
    await done;
    await askAssistant(other, "Riassumi");

    expect(turns()[0]).toMatchObject({ status: "done", answer: "Prima conversazione." });
    expect(turns(assistantChatKey("acc-1", "t-2"))[0]).toMatchObject({ status: "done", answer: "Altra." });
  });
});
