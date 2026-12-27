import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * The assistant against the real router (only the providers are faked):
 * what it reports about the line, and a stop that reaches the model.
 */

const { settings, accounts, clients } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  accounts: [] as unknown[],
  clients: new Map<string, { generate: ReturnType<typeof vi.fn> }>(),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
  bumpDayCounter: vi.fn(),
  readDayCounter: () => 0,
}));
vi.mock("@/services/db/aiAccounts", () => ({ listAiAccounts: vi.fn(async () => accounts) }));
vi.mock("./providerManager", () => ({
  getProviderClient: vi.fn(async (account: { id: string }) => clients.get(account.id)),
}));
vi.mock("./mailboxRetrieval", () => ({ retrieveForQuestion: vi.fn(async () => ({ threads: [], usedQuery: "" })) }));
vi.mock("@/services/db/messages", () => ({ getMessagesByIds: vi.fn(async () => []) }));

import { resetAiStatusStore, useAiStatusStore } from "@/stores/aiStatusStore";
import { createMockDbMessage } from "@/test/mocks";
import { answerAssistant } from "./assistant";
import { AiError } from "./errors";
import { resetAiRouterState } from "./router";
import type { AiAccount, AiRequest } from "./types";

type Generate = (req: AiRequest) => Promise<string>;

function addAccount(id: string) {
  const account: AiAccount = { id, kind: "claude", label: id.toUpperCase(), baseUrl: null, secret: "key", meta: {}, createdAt: 0 };
  accounts.push(account);
  const generate = vi.fn<Generate>(async () => `Risposta di ${id}.`);
  clients.set(id, { generate });
  return generate;
}

const THREAD = [
  createMockDbMessage({ id: "m1", thread_id: "t-1", subject: "Preventivo", body_text: "Le invio il preventivo: 4.200 euro." }),
];

const ask = (question: string, options = {}) =>
  answerAssistant(
    { question, accountId: "acc-1", threadId: "t-1", messages: THREAD, user: { name: "Federico", addresses: ["f@example.com"] } },
    options,
  );

beforeEach(() => {
  vi.clearAllMocks();
  settings.clear();
  accounts.length = 0;
  clients.clear();
  resetAiRouterState();
  resetAiStatusStore();
  settings.set("ai_enabled", "true");
});

describe("the assistant on a real line", () => {
  it("says another model answered for as long as the first one is left alone, not only when it has just failed", async () => {
    const a = addAccount("a");
    addAccount("b");
    a.mockImplementation(async () => {
      throw new AiError("RATE_LIMITED");
    });
    settings.set("ai_line", JSON.stringify(["a", "b"].map((accountId) => ({ accountId, model: `${accountId}-model` }))));

    const first = await ask("Riassumi");
    expect(first.servedBy.label).toBe("B");
    expect(first.fallbackNote).toBe("Ha risposto B · b-model perché A non era disponibile");

    // The first account is in its cool-down: it is not even tried, and nothing fails.
    const second = await ask("Quanto costa?");
    expect(a).toHaveBeenCalledTimes(1);
    expect(second.servedBy.label).toBe("B");
    expect(second.fallbackNote).toBe(first.fallbackNote);
    // The same thing the app-wide notice is told.
    expect(useAiStatusStore.getState().last?.fellBack).toBe(true);
  });

  it("says nothing of the kind when the first model answers", async () => {
    addAccount("a");
    addAccount("b");
    settings.set("ai_line", JSON.stringify(["a", "b"].map((accountId) => ({ accountId, model: `${accountId}-model` }))));
    const result = await ask("Riassumi");
    expect(result.servedBy.label).toBe("A");
    expect(result.fallbackNote).toBeNull();
  });

  it("stops the model that is writing, and no other step is tried", async () => {
    const a = addAccount("a");
    const b = addAccount("b");
    settings.set("ai_line", JSON.stringify(["a", "b"].map((accountId) => ({ accountId, model: `${accountId}-model` }))));
    let providerSignal: AbortSignal | undefined;
    a.mockImplementation(
      (req) =>
        new Promise((_, reject) => {
          providerSignal = req.signal;
          req.onDelta?.("Giulia manda ");
          req.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
        }),
    );

    const controller = new AbortController();
    const deltas: string[] = [];
    const onRestart = vi.fn();
    const pending = ask("Riassumi", { signal: controller.signal, onDelta: (d: string) => deltas.push(d), onRestart });
    await vi.waitFor(() => expect(deltas).toEqual(["Giulia manda "]));

    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
    // The provider's own call was told to stop.
    expect(providerSignal?.aborted).toBe(true);
    expect(b).not.toHaveBeenCalled();
    // What had arrived is not thrown away: the chat keeps it as an interrupted answer.
    expect(onRestart).not.toHaveBeenCalled();
  });
});
