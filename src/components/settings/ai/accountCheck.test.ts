import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { getProviderClient, getAiAccount, readLine } = vi.hoisted(() => ({
  getProviderClient: vi.fn(),
  getAiAccount: vi.fn(),
  readLine: vi.fn(),
}));
vi.mock("@/services/ai/line", () => ({ readLine }));
vi.mock("@/services/ai/providerManager", () => ({ getProviderClient }));
vi.mock("@/services/db/aiAccounts", () => ({ getAiAccount }));

import { accountSetupProblem, checkAiAccount } from "./accountCheck";
import { AiError } from "@/services/ai/errors";
import { createMockAiAccount as aiAccount } from "@/test/mocks";
import type { AiAccount } from "@/services/ai/types";

function clientChecking(check: () => Promise<unknown>) {
  return { generate: vi.fn(), listModels: vi.fn(), check: vi.fn(check) };
}

/** The account as saved: the check reads it itself, by id. */
function saved(account: AiAccount = aiAccount()) {
  getAiAccount.mockResolvedValue(account);
  return account.id;
}

beforeEach(() => {
  vi.clearAllMocks();
  readLine.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("checkAiAccount", () => {
  it("says what is missing without calling anyone", async () => {
    expect(await checkAiAccount(saved(aiAccount({ secret: null })))).toEqual({ ok: false, message: "Manca la chiave." });
    expect(await checkAiAccount(saved(aiAccount({ kind: "openai_compatible", secret: null, baseUrl: null })))).toEqual({
      ok: false,
      message: "Manca l'indirizzo del server.",
    });
    expect(accountSetupProblem(aiAccount({ kind: "future_kind" as never }))).toBe(
      "Questo tipo di account non è disponibile in questa versione.",
    );
    // A ChatGPT account has a sign-in, not a key: without one (or with something else saved) it says so.
    expect(accountSetupProblem(aiAccount({ kind: "chatgpt", secret: null }))).toBe(
      "Accesso a ChatGPT non attivo: accedi di nuovo.",
    );
    expect(accountSetupProblem(aiAccount({ kind: "chatgpt", secret: "key-1" }))).toBe(
      "Accesso a ChatGPT non attivo: accedi di nuovo.",
    );
    expect(accountSetupProblem(aiAccount({ kind: "ollama", secret: null, baseUrl: null }))).toBeNull();
    expect(getProviderClient).not.toHaveBeenCalled();
  });

  it("reads the account itself, so the page that asks never holds its key", async () => {
    const account = aiAccount({ id: "a9", secret: "sk-live" });
    getAiAccount.mockResolvedValue(account);
    getProviderClient.mockResolvedValue(clientChecking(async () => ({ ok: true })));

    expect(await checkAiAccount("a9")).toEqual({ ok: true });

    expect(getAiAccount).toHaveBeenCalledWith("a9");
    expect(getProviderClient.mock.calls[0]?.[0]).toBe(account);
  });

  it("answers for an account that is no longer there", async () => {
    getAiAccount.mockResolvedValue(null);

    expect(await checkAiAccount("gone")).toEqual({ ok: false, message: "Questo account non esiste più." });
    expect(getProviderClient).not.toHaveBeenCalled();
  });

  it("gives the Italian reason when the provider refuses", async () => {
    getProviderClient.mockResolvedValue(
      clientChecking(async () => ({ ok: false, error: new AiError("AUTH_ERROR", undefined, "Incorrect API key sk-abc") })),
    );

    const result = await checkAiAccount(saved());

    expect(result).toEqual({ ok: false, message: "La chiave non è valida o è scaduta." });
    expect(JSON.stringify(result)).not.toContain("sk-abc");
  });

  it("answers also when the account cannot be read, the client cannot be built or the check throws", async () => {
    getAiAccount.mockRejectedValueOnce(new Error("db closed"));
    expect((await checkAiAccount("a1")).ok).toBe(false);

    getProviderClient.mockRejectedValueOnce(new AiError("NETWORK_ERROR"));
    expect(await checkAiAccount(saved())).toEqual({
      ok: false,
      message: "Il servizio AI non è raggiungibile. Controlla la connessione.",
    });

    getProviderClient.mockResolvedValueOnce(
      clientChecking(async () => {
        throw new Error("boom");
      }),
    );
    expect((await checkAiAccount(saved())).ok).toBe(false);
  });

  describe("the models written on the lines", () => {
    const server = () => aiAccount({ id: "l1", kind: "ollama", secret: null, baseUrl: "http://localhost:11434" });
    const listing = (listModels: () => Promise<unknown>) =>
      getProviderClient.mockResolvedValue({ ...clientChecking(async () => ({ ok: true })), listModels });
    const onLines = (interactive: string[], background: string[] = []) =>
      readLine.mockImplementation(async (tier: string) =>
        (tier === "interactive" ? interactive : background).map((model) => ({ accountId: "l1", model })),
      );

    it("says which one the server does not have, whatever the line", async () => {
      listing(async () => [{ id: "llama3.2:latest", label: "llama3.2" }]);
      onLines(["llama3.2"], ["lama3.2"]);
      expect(await checkAiAccount(saved(server()))).toEqual({
        ok: true,
        warning: "Risponde, ma non ha il modello «lama3.2» che hai messo nella linea.",
      });
    });

    it("has nothing to say when all are there, none is written, or the list cannot be read", async () => {
      listing(async () => [{ id: "llama3.2:latest", label: "llama3.2" }]);
      onLines(["llama3.2", "llama3.2:latest"]);
      expect(await checkAiAccount(saved(server()))).toEqual({ ok: true });
      onLines([""]);
      expect(await checkAiAccount(saved(server()))).toEqual({ ok: true });

      onLines(["altro"]);
      listing(async () => []);
      expect(await checkAiAccount(saved(server()))).toEqual({ ok: true });
      listing(async () => {
        throw new Error("boom");
      });
      expect(await checkAiAccount(saved(server()))).toEqual({ ok: true });
    });
  });

  it("gives up on a server that never answers", async () => {
    vi.useFakeTimers();
    getProviderClient.mockResolvedValue(clientChecking(() => new Promise(() => {})));

    const pending = checkAiAccount(saved(), 5_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await pending).toEqual({ ok: false, message: "Il modello non ha risposto in tempo." });
  });
});
