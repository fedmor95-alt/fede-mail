import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { getProviderClient } = vi.hoisted(() => ({ getProviderClient: vi.fn() }));
vi.mock("@/services/ai/providerManager", () => ({ getProviderClient }));

import { accountSetupProblem, checkAiAccount } from "./accountCheck";
import { AiError } from "@/services/ai/errors";
import { createMockAiAccount as aiAccount } from "@/test/mocks";

function clientChecking(check: () => Promise<unknown>) {
  return { generate: vi.fn(), listModels: vi.fn(), check: vi.fn(check) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("checkAiAccount", () => {
  it("says what is missing without calling anyone", async () => {
    expect(await checkAiAccount(aiAccount({ secret: null }))).toEqual({ ok: false, message: "Manca la chiave." });
    expect(await checkAiAccount(aiAccount({ kind: "openai_compatible", secret: null, baseUrl: null }))).toEqual({
      ok: false,
      message: "Manca l'indirizzo del server.",
    });
    expect(accountSetupProblem(aiAccount({ kind: "chatgpt" }))).toBe(
      "Questo tipo di account non è disponibile in questa versione.",
    );
    expect(accountSetupProblem(aiAccount({ kind: "ollama", secret: null, baseUrl: null }))).toBeNull();
    expect(getProviderClient).not.toHaveBeenCalled();
  });

  it("reports an account that works", async () => {
    getProviderClient.mockResolvedValue(clientChecking(async () => ({ ok: true })));
    expect(await checkAiAccount(aiAccount())).toEqual({ ok: true });
  });

  it("gives the Italian reason when the provider refuses", async () => {
    getProviderClient.mockResolvedValue(
      clientChecking(async () => ({ ok: false, error: new AiError("AUTH_ERROR", undefined, "Incorrect API key sk-abc") })),
    );

    const result = await checkAiAccount(aiAccount());

    expect(result).toEqual({ ok: false, message: "La chiave non è valida o è scaduta." });
    expect(JSON.stringify(result)).not.toContain("sk-abc");
  });

  it("answers also when the client cannot be built or the check throws", async () => {
    getProviderClient.mockRejectedValueOnce(new AiError("NETWORK_ERROR"));
    expect(await checkAiAccount(aiAccount())).toEqual({
      ok: false,
      message: "Il servizio AI non è raggiungibile. Controlla la connessione.",
    });

    getProviderClient.mockResolvedValueOnce(
      clientChecking(async () => {
        throw new Error("boom");
      }),
    );
    expect((await checkAiAccount(aiAccount())).ok).toBe(false);
  });

  it("gives up on a server that never answers", async () => {
    vi.useFakeTimers();
    getProviderClient.mockResolvedValue(clientChecking(() => new Promise(() => {})));

    const pending = checkAiAccount(aiAccount(), 5_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await pending).toEqual({ ok: false, message: "Il modello non ha risposto in tempo." });
  });
});
