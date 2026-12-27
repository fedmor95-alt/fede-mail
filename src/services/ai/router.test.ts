import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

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
  // What the single SQL statement does: one more for the day, or 1 on a new day.
  bumpDayCounter: vi.fn(async (key: string, day: string) => {
    const [savedDay, count] = (settings.get(key) ?? "").split(":");
    settings.set(key, `${day}:${savedDay === day ? Number(count) + 1 : 1}`);
  }),
  readDayCounter: (raw: string | null, day: string) =>
    raw?.startsWith(`${day}:`) ? Number(raw.slice(day.length + 1)) || 0 : 0,
}));

vi.mock("@/services/db/aiAccounts", () => ({
  listAiAccounts: vi.fn(async () => accounts),
}));

vi.mock("./providerManager", () => ({
  getProviderClient: vi.fn(async (account: { id: string }) => {
    const client = clients.get(account.id);
    if (!client) throw new Error(`no fake client for ${account.id}`);
    return client;
  }),
}));

import {
  extractJsonDocument,
  getBackgroundBudget,
  getLineStatus,
  isAiAvailable,
  onAiCooldownsChanged,
  requireUsableLine,
  resetAiRouterState,
  runAi,
  runAiJson,
} from "./router";
import { AiError, aiErrorMessageForCode, type AiErrorCode } from "./errors";
import { notifyAiConfigChanged } from "./configEvents";
import { AI_OFF_SENTENCE, featureOffSentence, setAiFeatureEnabled, setAiMasterEnabled } from "./featureSwitches";
import { getProviderClient } from "./providerManager";
import { resetAiStatusStore, useAiStatusStore } from "@/stores/aiStatusStore";
import type { AiAccount, AiAccountKind, AiRequest } from "./types";

type Generate = (req: AiRequest) => Promise<string>;

function addAccount(id: string, kind: AiAccountKind = "claude", overrides: Partial<AiAccount> = {}) {
  const account: AiAccount = {
    id,
    kind,
    label: id.toUpperCase(),
    baseUrl: kind === "openai_compatible" ? "http://localhost:8080" : null,
    secret: "key",
    meta: {},
    createdAt: 0,
    ...overrides,
  };
  accounts.push(account);
  const generate = vi.fn<Generate>(async () => `answer from ${id}`);
  clients.set(id, { generate });
  return generate;
}

function setLine(tier: "interactive" | "background", ...ids: string[]) {
  settings.set(
    tier === "interactive" ? "ai_line" : "ai_background_line",
    JSON.stringify(ids.map((accountId) => ({ accountId, model: `${accountId}-model` }))),
  );
}

/** A line whose steps name their model: the same account can be on it more than once. */
function setSteps(tier: "interactive" | "background", ...steps: [accountId: string, model: string][]) {
  settings.set(
    tier === "interactive" ? "ai_line" : "ai_background_line",
    JSON.stringify(steps.map(([accountId, model]) => ({ accountId, model }))),
  );
}

/** Every call made so far, as "account/model", in order. */
function asked(): string[] {
  return vi.mocked(getProviderClient).mock.calls.map(([account, model]) => `${account.id}/${model}`);
}

const ask = { feature: "test", tier: "interactive" as const };
const job = { feature: "test_job", tier: "background" as const };
const hello = { system: "sys", messages: [{ role: "user" as const, content: "ciao" }] };

function failing(code: AiErrorCode): Generate {
  return async () => {
    throw new AiError(code);
  };
}

/** A call that never answers until its signal is aborted. */
const hanging: Generate = (req) =>
  new Promise((_, reject) => {
    req.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
  });

describe("router", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.clear();
    accounts.length = 0;
    clients.clear();
    resetAiRouterState();
    resetAiStatusStore();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("order", () => {
    it("asks the first step and stops there when it answers", async () => {
      const a = addAccount("a");
      const b = addAccount("b");
      setLine("interactive", "a", "b");

      const result = await runAi(ask, hello);

      expect(result.text).toBe("answer from a");
      expect(result.servedBy).toEqual({ accountId: "a", label: "A", kind: "claude", model: "a-model" });
      expect(result.attempts).toEqual([]);
      expect(result.fellBack).toBe(false);
      expect(b).not.toHaveBeenCalled();
      expect(a.mock.calls[0]?.[0]).toMatchObject({ system: "sys", messages: hello.messages });
      expect(useAiStatusStore.getState().last).toMatchObject({ feature: "test", fellBack: false });
      expect(useAiStatusStore.getState().notice).toBeNull();
    });

    it("always asks the provider to stream, so silence can be noticed", async () => {
      const a = addAccount("a");
      setLine("interactive", "a");

      await runAi(ask, hello);

      const req = a.mock.calls[0]?.[0];
      expect(typeof req?.onDelta).toBe("function");
      expect(typeof req?.onActivity).toBe("function");
    });

    it("forwards streamed text to the caller", async () => {
      addAccount("a").mockImplementation(async (req) => {
        req.onDelta?.("Buon");
        req.onDelta?.("giorno");
        return "Buongiorno";
      });
      setLine("interactive", "a");
      const deltas: string[] = [];

      const result = await runAi(ask, { ...hello, onDelta: (d) => deltas.push(d) });

      expect(result.text).toBe("Buongiorno");
      expect(deltas).toEqual(["Buon", "giorno"]);
    });
  });

  describe("fall-through", () => {
    it.each<AiErrorCode>([
      "AUTH_ERROR",
      "RATE_LIMITED",
      "QUOTA_EXCEEDED",
      "NETWORK_ERROR",
      "REFUSED",
      "MODEL_NOT_FOUND",
      "CONTEXT_TOO_LONG",
      "TIMEOUT",
      "BAD_RESPONSE",
      "NOT_CONFIGURED",
    ])("moves to the next step on %s", async (code) => {
      addAccount("a").mockImplementation(failing(code));
      addAccount("b");
      setLine("interactive", "a", "b");

      const result = await runAi(ask, hello);

      expect(result.text).toBe("answer from b");
      expect(result.servedBy.accountId).toBe("b");
      expect(result.attempts).toEqual([{ accountId: "a", model: "a-model", error: code }]);
      expect(result.fellBack).toBe(true);
    });

    it("classifies a raw provider error before moving on", async () => {
      addAccount("a").mockRejectedValue(Object.assign(new Error("Too Many Requests"), { status: 429 }));
      addAccount("b");
      setLine("interactive", "a", "b");

      const result = await runAi(ask, hello);

      expect(result.attempts[0]?.error).toBe("RATE_LIMITED");
    });

    it("treats an empty answer as unusable", async () => {
      addAccount("a").mockResolvedValue("   ");
      addAccount("b");
      setLine("interactive", "a", "b");

      const result = await runAi(ask, hello);

      expect(result.servedBy.accountId).toBe("b");
      expect(result.attempts[0]?.error).toBe("BAD_RESPONSE");
    });

    it("announces the fallback once for interactive requests", async () => {
      addAccount("a").mockImplementation(failing("REFUSED"));
      addAccount("b");
      setLine("interactive", "a", "b");

      await runAi(ask, hello);

      const { notice } = useAiStatusStore.getState();
      expect(notice).toMatchObject({ fellBack: true, first: { accountId: "a", label: "A", model: "a-model" }, servedBy: { label: "B", model: "b-model" } });
    });

    it("skips an account without a key, or without a sign-in it can use, without calling it", async () => {
      const noKey = addAccount("a", "claude", { secret: null });
      const chatgpt = addAccount("g", "chatgpt");
      addAccount("b");
      setLine("interactive", "a", "g", "b");

      const result = await runAi(ask, hello);

      expect(result.servedBy.accountId).toBe("b");
      expect(noKey).not.toHaveBeenCalled();
      expect(chatgpt).not.toHaveBeenCalled();
      expect(result.attempts.map((a) => a.error)).toEqual(["NOT_CONFIGURED", "NOT_CONFIGURED"]);
    });

    it("throws the first step's error, with every attempt, when all fail", async () => {
      addAccount("a").mockImplementation(failing("AUTH_ERROR"));
      addAccount("b").mockImplementation(failing("NETWORK_ERROR"));
      setLine("interactive", "a", "b");

      const error = await runAi(ask, hello).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AiError);
      expect((error as AiError).code).toBe("AUTH_ERROR");
      expect((error as AiError).attempts).toEqual([
        { accountId: "a", model: "a-model", error: "AUTH_ERROR" },
        { accountId: "b", model: "b-model", error: "NETWORK_ERROR" },
      ]);
      expect(useAiStatusStore.getState().last).toBeNull();
    });

    it("says nothing is configured when the line is empty or AI is switched off", async () => {
      await expect(runAi(ask, hello)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });

      const a = addAccount("a");
      setLine("interactive", "a");
      settings.set("ai_enabled", "false");

      await expect(runAi(ask, hello)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      expect(a).not.toHaveBeenCalled();
      expect(await isAiAvailable()).toBe(false);
    });

    it("ignores steps whose account was deleted", async () => {
      const b = addAccount("b");
      setLine("interactive", "gone", "b");

      const result = await runAi(ask, hello);

      expect(result.attempts).toEqual([]);
      expect(b).toHaveBeenCalledTimes(1);
      expect(useAiStatusStore.getState().last?.fellBack).toBe(false);
    });
  });

  describe("abort", () => {
    it("stops at once and does not try the next step", async () => {
      addAccount("a").mockImplementation(hanging);
      const b = addAccount("b");
      setLine("interactive", "a", "b");
      const controller = new AbortController();

      const pending = runAi(ask, { ...hello, signal: controller.signal });
      await vi.waitFor(() => expect(clients.get("a")?.generate).toHaveBeenCalled());
      controller.abort();

      await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
      expect(b).not.toHaveBeenCalled();
    });

    it("stops when the caller aborts while the line is still being read", async () => {
      const a = addAccount("a");
      setLine("interactive", "a");
      const controller = new AbortController();

      const pending = runAi(ask, { ...hello, signal: controller.signal });
      controller.abort();

      await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
      expect(a).not.toHaveBeenCalled();
    });

    it("does not start when the signal is already aborted", async () => {
      const a = addAccount("a");
      setLine("interactive", "a");
      const controller = new AbortController();
      controller.abort();

      await expect(runAi(ask, { ...hello, signal: controller.signal })).rejects.toMatchObject({ code: "ABORTED" });
      expect(a).not.toHaveBeenCalled();
    });

    it("does not put the account in cool-down after an abort", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(hanging);
      addAccount("b");
      setLine("interactive", "a", "b");
      const controller = new AbortController();

      const pending = runAi(ask, { ...hello, signal: controller.signal });
      await vi.waitFor(() => expect(a).toHaveBeenCalled());
      controller.abort();
      await pending.catch(() => {});

      expect((await runAi(ask, hello)).servedBy.accountId).toBe("a");
    });

    it("reads a connection cut nobody asked for as a network failure", async () => {
      addAccount("a").mockRejectedValue(new DOMException("The operation was aborted", "AbortError"));
      addAccount("b");
      setLine("interactive", "a", "b");

      const result = await runAi(ask, hello);

      expect(result.attempts[0]?.error).toBe("NETWORK_ERROR");
      expect(result.servedBy.accountId).toBe("b");
    });
  });

  describe("restart", () => {
    it("tells the caller to discard streamed text when a step fails half way", async () => {
      addAccount("a").mockImplementation(async (req) => {
        req.onDelta?.("Risposta a me");
        throw Object.assign(new Error("connection reset"), { status: 502 });
      });
      addAccount("b").mockImplementation(async (req) => {
        req.onDelta?.("Risposta intera");
        return "Risposta intera";
      });
      setLine("interactive", "a", "b");
      const shown: string[] = [];
      const onRestart = vi.fn(() => {
        shown.length = 0;
      });

      const result = await runAi(ask, { ...hello, onDelta: (d) => shown.push(d), onRestart });

      expect(onRestart).toHaveBeenCalledTimes(1);
      expect(shown).toEqual(["Risposta intera"]);
      expect(result.text).toBe("Risposta intera");
    });

    it("discards text streamed before a refusal", async () => {
      addAccount("a").mockImplementation(async (req) => {
        req.onDelta?.("Inizio");
        throw new AiError("REFUSED");
      });
      setLine("interactive", "a");
      const onRestart = vi.fn();

      await expect(runAi(ask, { ...hello, onDelta: () => {}, onRestart })).rejects.toMatchObject({ code: "REFUSED" });
      expect(onRestart).toHaveBeenCalledTimes(1);
    });

    it("does not ask for a restart when nothing was streamed", async () => {
      addAccount("a").mockImplementation(failing("NETWORK_ERROR"));
      addAccount("b");
      setLine("interactive", "a", "b");
      const onRestart = vi.fn();

      await runAi(ask, { ...hello, onDelta: () => {}, onRestart });

      expect(onRestart).not.toHaveBeenCalled();
    });
  });

  describe("timeout", () => {
    it("gives up on a silent step after 45 seconds and tries the next", async () => {
      vi.useFakeTimers();
      const a = addAccount("a");
      a.mockImplementation(hanging);
      addAccount("b");
      setLine("interactive", "a", "b");

      const pending = runAi(ask, hello);
      await vi.advanceTimersByTimeAsync(44_000);
      expect(clients.get("b")?.generate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      const result = await pending;

      expect(result.servedBy.accountId).toBe("b");
      expect(result.attempts).toEqual([{ accountId: "a", model: "a-model", error: "TIMEOUT" }]);
      expect(a.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    });

    it("waits 90 seconds for automatic jobs", async () => {
      vi.useFakeTimers();
      addAccount("a").mockImplementation(hanging);
      setLine("background", "a");

      const pending = runAi(job, hello).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(31_000);

      expect(await pending).toMatchObject({ code: "TIMEOUT" });
    });

    it("keeps waiting while the model shows signs of life", async () => {
      vi.useFakeTimers();
      addAccount("a").mockImplementation(async (req) => {
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 30_000));
          req.onActivity?.();
        }
        return "lenta ma viva";
      });
      setLine("interactive", "a");

      const pending = runAi(ask, hello);
      await vi.advanceTimersByTimeAsync(130_000);

      expect((await pending).text).toBe("lenta ma viva");
    });

    it("honours a per-request timeout", async () => {
      vi.useFakeTimers();
      addAccount("a").mockImplementation(hanging);
      setLine("interactive", "a");

      const pending = runAi(ask, { ...hello, timeoutMs: 1_000 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_100);

      expect(await pending).toMatchObject({ code: "TIMEOUT" });
    });
  });

  describe("cool-down", () => {
    it("leaves a failed account alone while another step is available", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("AUTH_ERROR"));
      addAccount("b");
      setLine("interactive", "a", "b");

      await runAi(ask, hello);
      const second = await runAi(ask, hello);

      expect(a).toHaveBeenCalledTimes(1);
      expect(second.servedBy.accountId).toBe("b");
      expect(second.attempts).toEqual([]);
      // Nothing failed this time, but the first step still did not answer.
      expect(second.fellBack).toBe(true);
      expect((await getLineStatus())[0]?.cooldown?.code).toBe("AUTH_ERROR");
    });

    it("keeps the sentence the failure came with, to say why the account is left alone", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(async () => {
        throw new AiError("AUTH_ERROR", "Il tuo account non può usare il piano da altre app.");
      });
      const b = addAccount("b");
      b.mockImplementationOnce(failing("RATE_LIMITED"));
      addAccount("c");
      setLine("interactive", "a", "b", "c");

      await runAi(ask, hello);

      const [first, second] = await getLineStatus();
      expect(first?.cooldown).toMatchObject({
        code: "AUTH_ERROR",
        message: "Il tuo account non può usare il piano da altre app.",
      });
      // A failure with no words of its own carries the sentence of its code.
      expect(second?.cooldown).toMatchObject({ code: "RATE_LIMITED", message: aiErrorMessageForCode("RATE_LIMITED") });
    });

    it.each<[AiErrorCode, number]>([
      ["AUTH_ERROR", 10 * 60_000],
      ["QUOTA_EXCEEDED", 10 * 60_000],
      ["MODEL_NOT_FOUND", 10 * 60_000],
      ["RATE_LIMITED", 60_000],
      ["NETWORK_ERROR", 30_000],
      ["TIMEOUT", 30_000],
    ])("tries the account again after the %s pause", async (code, pause) => {
      vi.useFakeTimers();
      const a = addAccount("a");
      a.mockImplementationOnce(failing(code));
      addAccount("b");
      setLine("interactive", "a", "b");

      await runAi(ask, hello);
      await vi.advanceTimersByTimeAsync(pause - 1_000);
      expect((await runAi(ask, hello)).servedBy.accountId).toBe("b");
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await runAi(ask, hello)).servedBy.accountId).toBe("a");
    });

    it.each<AiErrorCode>(["REFUSED", "BAD_RESPONSE", "CONTEXT_TOO_LONG"])(
      "does not pause an account after %s",
      async (code) => {
        const a = addAccount("a");
        a.mockImplementationOnce(failing(code));
        addAccount("b");
        setLine("interactive", "a", "b");

        await runAi(ask, hello);

        expect((await runAi(ask, hello)).servedBy.accountId).toBe("a");
      },
    );

    it("tries paused accounts anyway when nothing else is left", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      setLine("interactive", "a");

      await runAi(ask, hello).catch(() => {});
      const result = await runAi(ask, hello);

      expect(result.servedBy.accountId).toBe("a");
      expect(a).toHaveBeenCalledTimes(2);
    });

    it("falls back to a paused account when the available one fails", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      const b = addAccount("b");
      setLine("interactive", "a", "b");
      await runAi(ask, hello);

      b.mockImplementationOnce(failing("NETWORK_ERROR"));
      const result = await runAi(ask, hello);

      expect(result.servedBy.accountId).toBe("a");
      expect(result.attempts).toEqual([{ accountId: "b", model: "b-model", error: "NETWORK_ERROR" }]);
    });

    it("forgets every pause when accounts or lines change", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("AUTH_ERROR"));
      addAccount("b");
      setLine("interactive", "a", "b");
      await runAi(ask, hello);

      notifyAiConfigChanged();

      expect((await runAi(ask, hello)).servedBy.accountId).toBe("a");
    });

    // The settings page of another window saves a new key: its change notice
    // never reaches this window, only the database does.
    it("forgets a pause when the account's key was changed from another window", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("AUTH_ERROR"));
      addAccount("b");
      setLine("interactive", "a", "b");
      await runAi(ask, hello);
      expect((await runAi(ask, hello)).servedBy.accountId).toBe("b");

      (accounts[0] as AiAccount).secret = "the right key";

      expect((await runAi(ask, hello)).servedBy.accountId).toBe("a");
    });

    // A ChatGPT account renews its tokens about every hour, by itself.
    it("keeps the pause of a ChatGPT account whose tokens were only renewed", async () => {
      const signedIn = (accessToken: string, subject = "user-1") =>
        JSON.stringify({ version: 1, clientId: "oaiapp_abc", subject, accessToken, refreshToken: `r-${accessToken}` });
      const plan = addAccount("a", "chatgpt", { secret: signedIn("at-1") });
      plan.mockImplementationOnce(failing("QUOTA_EXCEEDED"));
      addAccount("b");
      setLine("interactive", "a", "b");
      await runAi(ask, hello);
      expect((await getLineStatus())[0]?.cooldown?.code).toBe("QUOTA_EXCEEDED");

      (accounts[0] as AiAccount).secret = signedIn("at-2");

      expect((await runAi(ask, hello)).servedBy.accountId).toBe("b");
      expect(plan).toHaveBeenCalledTimes(1);

      // Someone else signing in on that account is a change like a new key.
      (accounts[0] as AiAccount).secret = signedIn("at-3", "user-2");

      expect((await runAi(ask, hello)).servedBy.accountId).toBe("a");
    });

    it("forgets a pause when the line was reordered from another window", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      addAccount("b");
      addAccount("c");
      setLine("interactive", "a", "b");
      await runAi(ask, hello);

      setLine("interactive", "a", "c");

      expect((await runAi(ask, hello)).servedBy.accountId).toBe("a");
    });

    it("keeps the pause while nothing changes", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("AUTH_ERROR"));
      addAccount("b");
      setLine("interactive", "a", "b");
      await runAi(ask, hello);

      await getLineStatus();
      await isAiAvailable();

      expect((await runAi(ask, hello)).servedBy.accountId).toBe("b");
      expect(a).toHaveBeenCalledTimes(1);
    });

    it("tells who is listening when an account is paused and when it is back before its time", async () => {
      const changed = vi.fn();
      const stop = onAiCooldownsChanged(changed);
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      const b = addAccount("b");
      setLine("interactive", "a", "b");

      await runAi(ask, hello);
      expect(changed).toHaveBeenCalledTimes(1);

      // b answers again: nothing about the pauses changed.
      await runAi(ask, hello);
      expect(changed).toHaveBeenCalledTimes(1);

      // b fails for a reason that pauses nobody, so a is tried anyway, and answers.
      b.mockImplementationOnce(failing("BAD_RESPONSE"));
      await runAi(ask, hello);
      expect(changed).toHaveBeenCalledTimes(2);
      expect((await getLineStatus())[0]?.cooldown).toBeNull();

      stop();
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      await runAi(ask, hello);
      expect(changed).toHaveBeenCalledTimes(2);
    });
  });

  // One account on two steps with two models: a local server, or one key
  // with a big model first and a small one behind it.
  describe("cool-down of one model", () => {
    it.each<AiErrorCode>(["RATE_LIMITED", "TIMEOUT", "MODEL_NOT_FOUND"])(
      "after %s leaves that model alone and goes straight to the account's other model",
      async (code) => {
        const a = addAccount("a");
        a.mockImplementationOnce(failing(code));
        setSteps("interactive", ["a", "big"], ["a", "small"]);

        const first = await runAi(ask, hello);
        expect(first.attempts).toEqual([{ accountId: "a", model: "big", error: code }]);
        expect(first.servedBy.model).toBe("small");

        const second = await runAi(ask, hello);

        // The model that failed is not paid for again at every request.
        expect(asked()).toEqual(["a/big", "a/small", "a/small"]);
        expect(second.servedBy.model).toBe("small");
        expect(second.attempts).toEqual([]);
        expect(second.fellBack).toBe(true);
        expect(useAiStatusStore.getState().last).toMatchObject({ fellBack: true });

        const [big, small] = await getLineStatus();
        expect(big?.cooldown?.code).toBe(code);
        expect(small?.cooldown).toBeNull();
      },
    );

    it("tries the model again when its own pause is over", async () => {
      vi.useFakeTimers();
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      setSteps("interactive", ["a", "big"], ["a", "small"]);

      await runAi(ask, hello);
      await vi.advanceTimersByTimeAsync(59_000);
      expect((await runAi(ask, hello)).servedBy.model).toBe("small");
      await vi.advanceTimersByTimeAsync(1_500);
      const back = await runAi(ask, hello);

      expect(back.servedBy.model).toBe("big");
      expect(back.fellBack).toBe(false);
    });

    it.each<AiErrorCode>(["AUTH_ERROR", "QUOTA_EXCEEDED", "NETWORK_ERROR"])(
      "after %s leaves every model of the account alone",
      async (code) => {
        const a = addAccount("a");
        a.mockImplementationOnce(failing(code));
        addAccount("b");
        setSteps("interactive", ["a", "big"], ["a", "small"], ["b", "other"]);

        const result = await runAi(ask, hello);

        expect(asked()).toEqual(["a/big", "b/other"]);
        expect(result.servedBy.accountId).toBe("b");
        const [big, small, other] = await getLineStatus();
        expect(big?.cooldown?.code).toBe(code);
        expect(small?.cooldown?.code).toBe(code);
        expect(other?.cooldown).toBeNull();
      },
    );

    it("keeps one model's pause when another model of the account answers", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      setSteps("interactive", ["a", "big"], ["a", "small"]);

      await runAi(ask, hello);
      await runAi(ask, hello);

      const [big, small] = await getLineStatus();
      expect(big?.cooldown?.code).toBe("RATE_LIMITED");
      expect(small?.cooldown).toBeNull();
    });

    it("lifts a model's pause when that model answers", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED"));
      setSteps("interactive", ["a", "big"]);
      await runAi(ask, hello).catch(() => {});
      expect((await getLineStatus())[0]?.cooldown?.code).toBe("RATE_LIMITED");

      // Nothing else is left, so the paused model is tried anyway.
      await runAi(ask, hello);

      expect((await getLineStatus())[0]?.cooldown).toBeNull();
    });

    it("lifts the account's pause when any of its models answers", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("NETWORK_ERROR"));
      setSteps("interactive", ["a", "big"], ["a", "small"]);

      const result = await runAi(ask, hello);

      expect(result.servedBy.model).toBe("small");
      const [big, small] = await getLineStatus();
      expect(big?.cooldown).toBeNull();
      expect(small?.cooldown).toBeNull();
    });

    it("shows the pause that ends later when both the account and the model are paused", async () => {
      vi.useFakeTimers();
      const a = addAccount("a");
      a.mockImplementationOnce(failing("RATE_LIMITED")); // big: 60 s, the model
      a.mockImplementationOnce(failing("NETWORK_ERROR")); // small: 30 s, the account
      setSteps("interactive", ["a", "big"], ["a", "small"]);

      await runAi(ask, hello).catch(() => {});

      const [big, small] = await getLineStatus();
      expect(big?.cooldown?.code).toBe("RATE_LIMITED");
      expect(small?.cooldown?.code).toBe("NETWORK_ERROR");
      await vi.advanceTimersByTimeAsync(31_000);
      const [bigLater, smallLater] = await getLineStatus();
      expect(bigLater?.cooldown?.code).toBe("RATE_LIMITED");
      expect(smallLater?.cooldown).toBeNull();
    });
  });

  describe("input budget", () => {
    it("gives cloud steps 120 000 characters and local steps 16 000", async () => {
      addAccount("cloud").mockImplementation(failing("NETWORK_ERROR"));
      addAccount("local", "ollama").mockImplementation(failing("NETWORK_ERROR"));
      addAccount("custom", "openai_compatible", { meta: { maxInputChars: 40_000 } });
      setLine("interactive", "cloud", "local", "custom");
      const budgets: number[] = [];

      await runAi(ask, {
        system: "sys",
        messages: ({ maxInputChars }) => {
          budgets.push(maxInputChars);
          return [{ role: "user", content: `fits ${maxInputChars}` }];
        },
      });

      expect(budgets).toEqual([120_000, 16_000, 40_000]);
      expect(clients.get("custom")?.generate.mock.calls[0]?.[0].messages).toEqual([
        { role: "user", content: "fits 40000" },
      ]);
    });

    it("moves on when the text cannot fit a step", async () => {
      const local = addAccount("local", "ollama");
      addAccount("cloud");
      setLine("interactive", "local", "cloud");

      const result = await runAi(ask, {
        system: "sys",
        messages: ({ maxInputChars }) => {
          if (maxInputChars < 50_000) throw new AiError("CONTEXT_TOO_LONG");
          return [{ role: "user", content: "long text" }];
        },
      });

      expect(local).not.toHaveBeenCalled();
      expect(result.servedBy.accountId).toBe("cloud");
      expect(result.attempts[0]?.error).toBe("CONTEXT_TOO_LONG");
    });

    it("lets a bug in the caller's builder surface as it is", async () => {
      addAccount("a");
      setLine("interactive", "a");

      await expect(
        runAi(ask, {
          system: "sys",
          messages: () => {
            throw new TypeError("bug");
          },
        }),
      ).rejects.toBeInstanceOf(TypeError);
    });
  });

  describe("runAiJson", () => {
    const asStrings = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null);

    it("reads JSON wrapped in fences or prose and asks for JSON mode", async () => {
      const a = addAccount("a");
      a.mockResolvedValue('Ecco:\n```json\n["uno", "due"]\n```');
      setLine("interactive", "a");

      const result = await runAiJson(ask, hello, asStrings);

      expect(result.value).toEqual(["uno", "due"]);
      expect(result.servedBy.accountId).toBe("a");
      expect(a.mock.calls[0]?.[0].json).toBe(true);
    });

    it("falls through when the answer is not JSON", async () => {
      addAccount("a").mockResolvedValue("Non posso rispondere in JSON.");
      addAccount("b").mockResolvedValue('["ok"]');
      setLine("interactive", "a", "b");

      const result = await runAiJson(ask, hello, asStrings);

      expect(result.value).toEqual(["ok"]);
      expect(result.attempts).toEqual([{ accountId: "a", model: "a-model", error: "BAD_RESPONSE" }]);
    });

    it("falls through when the caller's check turns the value down", async () => {
      addAccount("a").mockResolvedValue('{"not": "a list"}');
      addAccount("b").mockResolvedValue('["ok"]');
      setLine("interactive", "a", "b");

      expect((await runAiJson(ask, hello, asStrings)).servedBy.accountId).toBe("b");
    });

    // OpenAI's JSON mode can only write an object: a model asked for a list wraps it.
    it("accepts a list that came wrapped in an object", async () => {
      addAccount("a").mockResolvedValue('{"replies": ["uno", "due"]}');
      addAccount("b");
      setLine("interactive", "a", "b");

      const result = await runAiJson(ask, hello, asStrings);

      expect(result.value).toEqual(["uno", "due"]);
      expect(result.servedBy.accountId).toBe("a");
    });

    it("does not guess which list is meant when an object holds several", async () => {
      addAccount("a").mockResolvedValue('{"replies": ["uno"], "other": ["due"]}');
      addAccount("b").mockResolvedValue('["ok"]');
      setLine("interactive", "a", "b");

      expect((await runAiJson(ask, hello, asStrings)).servedBy.accountId).toBe("b");
    });

    it("gives the caller the object when that is what it asked for", async () => {
      const asObject = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as { items: string[] }) : null);
      addAccount("a").mockResolvedValue('{"items": ["uno"]}');
      setLine("interactive", "a");

      expect((await runAiJson(ask, hello, asObject)).value).toEqual({ items: ["uno"] });
    });

    it("throws BAD_RESPONSE when no step gives valid JSON", async () => {
      addAccount("a").mockResolvedValue("nope");
      setLine("interactive", "a");

      await expect(runAiJson(ask, hello, asStrings)).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    });
  });

  describe("automatic jobs", () => {
    it("use the background line only", async () => {
      const a = addAccount("a");
      const b = addAccount("b");
      setLine("interactive", "a");
      setLine("background", "b");

      const result = await runAi(job, hello);

      expect(result.servedBy.accountId).toBe("b");
      expect(a).not.toHaveBeenCalled();
      expect(b).toHaveBeenCalledTimes(1);
    });

    it("never touch an account that is only in the interactive line", async () => {
      const a = addAccount("a");
      setLine("interactive", "a");

      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      expect(a).not.toHaveBeenCalled();
      expect(await isAiAvailable("background")).toBe(false);
      expect(await isAiAvailable("interactive")).toBe(true);
      expect(await isAiAvailable()).toBe(true);
    });

    it("fall back without a notice", async () => {
      addAccount("a").mockImplementation(failing("NETWORK_ERROR"));
      addAccount("b");
      setLine("background", "a", "b");

      await runAi(job, hello);

      expect(useAiStatusStore.getState().last).toMatchObject({ fellBack: true, tier: "background" });
      expect(useAiStatusStore.getState().notice).toBeNull();
    });

    it("run one at a time", async () => {
      const releases: (() => void)[] = [];
      const a = addAccount("a");
      a.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            releases.push(() => resolve("done"));
          }),
      );
      setLine("background", "a");

      const first = runAi(job, hello);
      const second = runAi(job, hello);
      await vi.waitFor(() => expect(a).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(a).toHaveBeenCalledTimes(1);

      releases[0]?.();
      await first;
      await vi.waitFor(() => expect(a).toHaveBeenCalledTimes(2));
      releases[1]?.();
      await second;
    });

    it("do not hold up what the user clicks", async () => {
      let release: () => void = () => {};
      addAccount("slow").mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            release = () => resolve("done");
          }),
      );
      addAccount("a");
      setLine("background", "slow");
      setLine("interactive", "a");

      const background = runAi(job, hello);
      await vi.waitFor(() => expect(clients.get("slow")?.generate).toHaveBeenCalled());
      const clicked = await runAi(ask, hello);

      expect(clicked.text).toBe("answer from a");
      release();
      await background;
    });

    it("free the queue when a job fails", async () => {
      const a = addAccount("a");
      a.mockImplementationOnce(failing("REFUSED"));
      setLine("background", "a");

      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "REFUSED" });
      await expect(runAi(job, hello)).resolves.toMatchObject({ text: "answer from a" });
    });

    it("stop at the daily cap", async () => {
      const a = addAccount("a");
      setLine("background", "a");
      settings.set("ai_background_daily_cap", "2");

      await runAi(job, hello);
      await runAi(job, hello);

      expect(await getBackgroundBudget()).toEqual({ used: 2, cap: 2, remaining: 0 });
      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "DAILY_LIMIT" });
      expect(a).toHaveBeenCalledTimes(2);
    });

    it("count a job once, however many steps it tried", async () => {
      addAccount("a").mockImplementation(failing("NETWORK_ERROR"));
      addAccount("b");
      setLine("background", "a", "b");

      await runAi(job, hello);

      expect((await getBackgroundBudget()).used).toBe(1);
    });

    it("default to 400 a day and do not count interactive requests", async () => {
      addAccount("a");
      setLine("interactive", "a");
      await runAi(ask, hello);

      expect(await getBackgroundBudget()).toEqual({ used: 0, cap: 400, remaining: 400 });
    });

    it("start a new count at local midnight and remember it across restarts", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 11, 23, 23, 50));
      addAccount("a");
      setLine("background", "a");
      settings.set("ai_background_daily_cap", "1");

      await runAi(job, hello);
      resetAiRouterState();
      expect((await getBackgroundBudget()).used).toBe(1);
      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "DAILY_LIMIT" });

      vi.setSystemTime(new Date(2026, 11, 24, 0, 5));
      expect((await getBackgroundBudget()).used).toBe(0);
      await expect(runAi(job, hello)).resolves.toBeDefined();
    });

    // Every window has its own router: the count they share is the saved one.
    it("counts together with the jobs of the other windows", async () => {
      addAccount("a");
      setLine("background", "a");
      settings.set("ai_background_daily_cap", "5");

      await runAi(job, hello);
      await runAi(job, hello);
      // Meanwhile another window ran two jobs of its own, adding to the same saved count.
      const [day, count] = (settings.get("ai_background_usage") ?? "").split(":");
      expect(count).toBe("2");
      settings.set("ai_background_usage", `${day}:${Number(count) + 2}`);

      expect((await getBackgroundBudget()).used).toBe(4);
      await runAi(job, hello);
      expect(settings.get("ai_background_usage")).toBe(`${day}:5`);
      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "DAILY_LIMIT" });
    });

    it("stops at the cap reached by another window", async () => {
      const a = addAccount("a");
      setLine("background", "a");
      settings.set("ai_background_daily_cap", "3");
      await runAi(job, hello);

      const [day] = (settings.get("ai_background_usage") ?? "").split(":");
      settings.set("ai_background_usage", `${day}:3`);

      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "DAILY_LIMIT" });
      expect(a).toHaveBeenCalledTimes(1);
    });
  });

  describe("automatic jobs and pauses", () => {
    it("do not ask again, nor count, while every account is in cool-down", async () => {
      const bg = addAccount("bg");
      bg.mockRejectedValue(new AiError("QUOTA_EXCEEDED", "Credito finito."));
      setLine("background", "bg");
      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });

      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "QUOTA_EXCEEDED", message: "Credito finito." });

      expect(bg).toHaveBeenCalledTimes(1);
      expect((await getBackgroundBudget()).used).toBe(1);
    });

    it("try a paused account anyway when somebody is waiting for the job", async () => {
      const bg = addAccount("bg");
      bg.mockRejectedValueOnce(new AiError("NETWORK_ERROR"));
      setLine("background", "bg");
      await expect(runAi(job, hello)).rejects.toMatchObject({ code: "NETWORK_ERROR" });

      expect((await runAi({ ...job, userWaiting: true }, hello)).text).toBe("answer from bg");
    });
  });

  describe("the queue of the automatic jobs", () => {
    it("does not hold up a job somebody is waiting for, which still counts", async () => {
      const bg = addAccount("bg");
      setLine("background", "bg");
      bg.mockImplementationOnce(hanging);
      const stop = new AbortController();
      const slow = runAi(job, { ...hello, signal: stop.signal });
      await vi.waitFor(() => expect(bg).toHaveBeenCalledTimes(1));

      expect((await runAi({ ...job, userWaiting: true }, hello)).text).toBe("answer from bg");
      expect((await getBackgroundBudget()).used).toBe(2);

      stop.abort();
      await expect(slow).rejects.toMatchObject({ code: "ABORTED" });
    });

    it("lets go at once of a waiting job that is stopped, and keeps the order of the others", async () => {
      const bg = addAccount("bg");
      setLine("background", "bg");
      let finish!: (text: string) => void;
      bg.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      const slow = runAi(job, hello);
      await vi.waitFor(() => expect(bg).toHaveBeenCalledTimes(1));

      const stop = new AbortController();
      const left = runAi(job, { ...hello, signal: stop.signal });
      const next = runAi(job, hello);
      stop.abort();
      await expect(left).rejects.toMatchObject({ code: "ABORTED" });
      expect(bg).toHaveBeenCalledTimes(1);

      finish("lento");
      await slow;
      await next;
      expect(bg).toHaveBeenCalledTimes(2);
    });
  });

  describe("requireUsableLine", () => {
    it("tells an empty line from having no account at all", async () => {
      await expect(requireUsableLine()).rejects.toMatchObject({ message: aiErrorMessageForCode("NOT_CONFIGURED") });

      addAccount("a");
      await expect(requireUsableLine()).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
        message: "La linea di fallback è vuota: aggiungi un passo nelle impostazioni AI.",
      });
      await expect(runAi(ask, hello)).rejects.toMatchObject({ message: expect.stringContaining("è vuota") });

      setLine("interactive", "a");
      await expect(requireUsableLine()).resolves.toBeUndefined();
    });

    it("fails when AI is off or no account of the line can be used", async () => {
      addAccount("a", "claude", { secret: null });
      setLine("interactive", "a");
      await expect(requireUsableLine()).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      settings.set("ai_enabled", "false");
      await expect(requireUsableLine()).rejects.toMatchObject({ message: AI_OFF_SENTENCE });
    });
  });

  describe("switches, read again before every step", () => {
    const summary = { feature: "thread_summary", tier: "interactive" as const };
    beforeEach(() => settings.set("ai_auto_summarize", "true"));

    /** The first step fails only when told to, so something can change meanwhile. */
    function slowFailure(id: string): () => void {
      let fail: () => void = () => {};
      addAccount(id).mockImplementation(
        () =>
          new Promise<string>((_, reject) => {
            fail = () => reject(new AiError("NETWORK_ERROR"));
          }),
      );
      return () => fail();
    }

    it("does not send the mail to the next account when the feature was turned off in another window", async () => {
      const fail = slowFailure("a");
      const b = addAccount("b");
      setLine("interactive", "a", "b");

      const answer = runAi(summary, hello);
      await vi.waitFor(() => expect(clients.get("a")?.generate).toHaveBeenCalled());
      // Another window: only the saved setting changes, no notice arrives here.
      settings.set("ai_auto_summarize", "false");
      fail();

      await expect(answer).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
        message: featureOffSentence("thread_summary"),
      });
      expect(b).not.toHaveBeenCalled();
    });

    it("stops a request under way when AI is turned off, without blaming the account", async () => {
      const a = addAccount("a");
      a.mockImplementation((req) => {
        req.onDelta?.("Inizio");
        return hanging(req);
      });
      const b = addAccount("b");
      setLine("interactive", "a", "b");
      const onRestart = vi.fn();

      const answer = runAi(summary, { ...hello, onDelta: vi.fn(), onRestart });
      await vi.waitFor(() => expect(a).toHaveBeenCalled());
      await setAiMasterEnabled(false);

      await expect(answer).rejects.toMatchObject({ code: "NOT_CONFIGURED", message: AI_OFF_SENTENCE });
      expect(a.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(onRestart).toHaveBeenCalledTimes(1);
      expect(b).not.toHaveBeenCalled();
      settings.set("ai_enabled", "true");
      expect((await getLineStatus("interactive"))[0]?.cooldown).toBeNull();
    });

    it("leaves alone a request of another feature", async () => {
      let finish: () => void = () => {};
      const a = addAccount("a");
      a.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            finish = () => resolve("fatto");
          }),
      );
      setLine("interactive", "a");

      const answer = runAi(summary, hello);
      await vi.waitFor(() => expect(a).toHaveBeenCalled());
      await setAiFeatureEnabled("smart_replies", false);
      finish();

      await expect(answer).resolves.toMatchObject({ text: "fatto" });
    });

    it("does not start a job whose switch went off while it waited its turn", async () => {
      let finish: () => void = () => {};
      const a = addAccount("a");
      a.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finish = () => resolve("fatto");
          }),
      );
      setLine("background", "a");

      const before = runAi(job, hello);
      const waiting = runAi({ feature: "auto_categorize", tier: "background" }, hello);
      await vi.waitFor(() => expect(a).toHaveBeenCalledTimes(1));
      settings.set("ai_auto_categorize", "false");
      finish();
      await before;

      await expect(waiting).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      expect(a).toHaveBeenCalledTimes(1);
      expect((await getBackgroundBudget()).used).toBe(1);
    });

    it("does not use an account taken off the line while the first one was answering", async () => {
      const fail = slowFailure("a");
      const b = addAccount("b");
      const c = addAccount("c");
      setLine("interactive", "a", "b", "c");

      const answer = runAi(ask, hello);
      await vi.waitFor(() => expect(clients.get("a")?.generate).toHaveBeenCalled());
      setLine("interactive", "a", "c");
      fail();

      await expect(answer).resolves.toMatchObject({ text: "answer from c", first: { label: "A" } });
      expect(b).not.toHaveBeenCalled();
      expect(c).toHaveBeenCalledTimes(1);
    });

    it("needs one of the switches named by the task, or only the master one when it names none", async () => {
      addAccount("a");
      setLine("interactive", "a");
      settings.set("ai_list_summaries", "false");
      settings.set("ai_auto_summarize", "false");
      const either = { ...ask, switches: ["list_summaries", "priority_inbox"] as const };

      await expect(runAi(either, hello)).resolves.toBeDefined();
      settings.set("ai_priority_inbox", "false");
      await expect(runAi(either, hello)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });

      await expect(runAi(summary, hello)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      await expect(runAi({ ...summary, switches: [] }, hello)).resolves.toBeDefined();
      settings.set("ai_enabled", "false");
      await expect(runAi({ ...summary, switches: [] }, hello)).rejects.toMatchObject({ message: AI_OFF_SENTENCE });
    });
  });

  describe("work nobody clicked for, on the interactive line", () => {
    const unasked = { feature: "test", tier: "interactive" as const, automatic: true };

    it("counts in the daily cap and stops there, while clicks go on", async () => {
      const a = addAccount("a");
      setLine("interactive", "a");
      settings.set("ai_background_daily_cap", "1");

      await runAi(unasked, hello);
      expect((await getBackgroundBudget()).used).toBe(1);
      await expect(runAi(unasked, hello)).rejects.toMatchObject({
        code: "DAILY_LIMIT",
        message: aiErrorMessageForCode("DAILY_LIMIT"),
      });
      expect(a).toHaveBeenCalledTimes(1);

      await expect(runAi(ask, hello)).resolves.toBeDefined();
      expect((await getBackgroundBudget()).used).toBe(1);
    });

    it("does not wait behind the background jobs", async () => {
      addAccount("slow").mockImplementation(hanging);
      addAccount("a");
      setLine("background", "slow");
      setLine("interactive", "a");
      const stop = new AbortController();
      const background = runAi(job, { ...hello, signal: stop.signal });
      await vi.waitFor(() => expect(clients.get("slow")?.generate).toHaveBeenCalled());

      await expect(runAi(unasked, hello)).resolves.toMatchObject({ text: "answer from a" });
      stop.abort();
      await expect(background).rejects.toMatchObject({ code: "ABORTED" });
    });
  });

  describe("an empty answer", () => {
    it("is one more failure, unless the caller can use it", async () => {
      const a = addAccount("a");
      const b = addAccount("b");
      a.mockResolvedValue("");
      setLine("background", "a", "b");

      await expect(runAi(job, { ...hello, allowEmpty: true })).resolves.toMatchObject({ text: "", fellBack: false });
      expect(b).not.toHaveBeenCalled();

      await expect(runAi(job, hello)).resolves.toMatchObject({ text: "answer from b" });
      expect(a).toHaveBeenCalledTimes(2);
    });
  });

  describe("getLineStatus", () => {
    it("shows each step with what stops it", async () => {
      addAccount("a", "claude", { secret: null });
      addAccount("b", "ollama", { secret: null });
      setLine("interactive", "a", "b");

      expect(await getLineStatus()).toEqual([
        { accountId: "a", label: "A", kind: "claude", model: "a-model", problem: "NOT_CONFIGURED", cooldown: null },
        { accountId: "b", label: "B", kind: "ollama", model: "b-model", problem: null, cooldown: null },
      ]);
      expect(await getLineStatus("background")).toEqual([]);
    });
  });
});

describe("extractJsonDocument", () => {
  it("parses plain JSON", () => {
    expect(extractJsonDocument('{"a": 1}')).toEqual({ a: 1 });
    expect(extractJsonDocument(" [1, 2] ")).toEqual([1, 2]);
  });

  it("parses JSON inside code fences", () => {
    expect(extractJsonDocument('```json\n{"a": [1, 2]}\n```')).toEqual({ a: [1, 2] });
    expect(extractJsonDocument("```\n[]\n```")).toEqual([]);
  });

  it("parses JSON surrounded by prose", () => {
    expect(extractJsonDocument('Certo! Ecco il risultato: {"title": "Chiamare {Mario}", "n": 2} Spero aiuti.')).toEqual({
      title: "Chiamare {Mario}",
      n: 2,
    });
    expect(extractJsonDocument('Note [vedi sotto]: ["a", "b"]')).toEqual(["a", "b"]);
  });

  it("is not confused by brackets and quotes inside strings", () => {
    expect(extractJsonDocument('Risposta: {"text": "usa ] e } e \\" liberamente"}')).toEqual({
      text: 'usa ] e } e " liberamente',
    });
  });

  it("returns undefined when there is no JSON", () => {
    expect(extractJsonDocument("")).toBeUndefined();
    expect(extractJsonDocument("Mi dispiace, non posso.")).toBeUndefined();
    expect(extractJsonDocument('{"cut": "off')).toBeUndefined();
  });
});
