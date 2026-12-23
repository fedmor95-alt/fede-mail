// @vitest-environment node
//
// The real router and the real openai_compatible provider, talking over real
// HTTP to servers started here. Only the database is replaced.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { settings, accounts } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  accounts: [] as import("./types").AiAccount[],
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
}));
vi.mock("@/services/db/aiAccounts", () => ({
  listAiAccounts: vi.fn(async () => accounts),
}));

import { AiError } from "./errors";
import { clearProviderClients } from "./providerManager";
import { createOpenAiCompatibleProvider } from "./providers/openaiCompatibleProvider";
import { registerAiProvider } from "./providers/registry";
import { resetAiRouterState, runAi, runAiJson } from "./router";
import { resetAiStatusStore, useAiStatusStore } from "@/stores/aiStatusStore";
import type { AiAccount } from "./types";

type Mode = "ok" | 401 | 429 | 500 | "hang" | "stall";

interface ChatBody {
  model: string;
  stream?: boolean;
  messages: { role: string; content: string }[];
}

/** A small server that speaks the OpenAI chat-completions protocol, with failures on request. */
class FakeModelServer {
  mode: Mode = "ok";
  /** Pieces the answer is streamed in. */
  pieces = ["Ciao", ", ", "mondo"];
  chats: { body: ChatBody; authorization: string | undefined }[] = [];
  modelLists = 0;
  /** Requests whose connection the client closed before an answer was finished. */
  droppedByClient = 0;
  private server: Server;

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  reset(): void {
    this.mode = "ok";
    this.pieces = ["Ciao", ", ", "mondo"];
    this.chats = [];
    this.modelLists = 0;
    this.droppedByClient = 0;
  }

  private fail(res: ServerResponse, status: 401 | 429 | 500): void {
    const messages = { 401: "Incorrect API key provided", 429: "Rate limit reached", 500: "The server had an error" };
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: messages[status] } }));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.on("close", () => {
      if (!res.writableFinished) this.droppedByClient += 1;
    });

    if (req.method === "GET" && req.url === "/v1/models") {
      this.modelLists += 1;
      if (this.mode === 401 || this.mode === 429 || this.mode === 500) return this.fail(res, this.mode);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "test-model" }, { id: "other-model" }] }));
      return;
    }

    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as ChatBody;
      this.chats.push({ body, authorization: req.headers.authorization });

      if (this.mode === "hang") return; // accepts the request and never answers
      if (this.mode === 401 || this.mode === 429 || this.mode === 500) return this.fail(res, this.mode);

      if (!body.stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: this.pieces.join("") } }] }));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const send = (delta: Record<string, unknown>) =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      send({ role: "assistant" });
      for (const [index, piece] of this.pieces.entries()) {
        // Each piece in its own packet, like a model writing.
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (res.destroyed) return;
        send({ content: piece });
        if (this.mode === "stall" && index === 0) return; // goes silent after the first words
      }
      res.end("data: [DONE]\n\n");
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  }
}

const main = new FakeModelServer();
const backup = new FakeModelServer();

function account(id: string, label: string, server: FakeModelServer, secret: string | null = null): AiAccount {
  return { id, kind: "openai_compatible", label, baseUrl: server.url, secret, meta: {}, createdAt: 1 };
}

function useLine(...ids: string[]) {
  settings.set("ai_line", JSON.stringify(ids.map((accountId) => ({ accountId, model: "test-model" }))));
}

const request = {
  system: "Sei un assistente.",
  messages: [{ role: "user" as const, content: "Saluta." }],
};
const task = { feature: "integration", tier: "interactive" as const };

beforeAll(async () => {
  await Promise.all([main.start(), backup.start()]);
  // The app reaches local servers through Tauri's HTTP plugin; here Node's own fetch takes its place.
  registerAiProvider(
    "openai_compatible",
    async (acc, model) =>
      createOpenAiCompatibleProvider({
        kind: "openai_compatible",
        baseUrl: acc.baseUrl ?? "",
        apiKey: acc.secret,
        model,
        fetch: globalThis.fetch,
      }),
    { requiresSecret: false, requiresBaseUrl: true },
  );
});

afterAll(async () => {
  await Promise.all([main.stop(), backup.stop()]);
});

beforeEach(() => {
  main.reset();
  backup.reset();
  settings.clear();
  accounts.length = 0;
  accounts.push(account("main", "Principale", main, "local-key"), account("backup", "Riserva", backup));
  useLine("main", "backup");
  resetAiRouterState();
  resetAiStatusStore();
  clearProviderClients();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("openai_compatible provider over real HTTP", () => {
  const provider = (server: FakeModelServer, apiKey: string | null = null) =>
    createOpenAiCompatibleProvider({ baseUrl: server.url, apiKey, model: "test-model", fetch: globalThis.fetch });

  it("lists the server's models and passes the check", async () => {
    expect(await provider(main).listModels()).toEqual([
      { id: "test-model", label: "test-model" },
      { id: "other-model", label: "other-model" },
    ]);
    expect(await provider(main).check()).toEqual({ ok: true });
    expect(main.chats).toHaveLength(0);
  });

  it("answers without streaming when nobody listens", async () => {
    const text = await provider(main, "local-key").generate(request);

    expect(text).toBe("Ciao, mondo");
    expect(main.chats).toHaveLength(1);
    const [chat] = main.chats;
    expect(chat?.body.stream).toBeFalsy();
    expect(chat?.body.model).toBe("test-model");
    expect(chat?.body.messages).toEqual([
      { role: "system", content: "Sei un assistente." },
      { role: "user", content: "Saluta." },
    ]);
    expect(chat?.authorization).toBe("Bearer local-key");
  });

  it("streams the answer piece by piece", async () => {
    const deltas: string[] = [];

    const text = await provider(main).generate({ ...request, onDelta: (d) => deltas.push(d) });

    expect(main.chats[0]?.body.stream).toBe(true);
    expect(main.chats[0]?.authorization).toBeUndefined();
    expect(deltas).toEqual(["Ciao", ", ", "mondo"]);
    expect(text).toBe("Ciao, mondo");
  });

  it.each([
    [401, "AUTH_ERROR"],
    [429, "RATE_LIMITED"],
    [500, "NETWORK_ERROR"],
  ] as const)("turns HTTP %i into %s, for a request and for the check", async (status, code) => {
    main.mode = status;

    await expect(provider(main).generate(request)).rejects.toMatchObject({ code });
    const check = await provider(main).check();
    expect(check.ok).toBe(false);
    expect(!check.ok && check.error.code).toBe(code);
  });

  it("reports a server that is not there as unreachable", async () => {
    const gone = new FakeModelServer();
    await gone.start();
    const url = gone.url;
    await gone.stop();

    const client = createOpenAiCompatibleProvider({ baseUrl: url, model: "test-model", fetch: globalThis.fetch });

    await expect(client.generate(request)).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    const check = await client.check();
    expect(!check.ok && check.error.code).toBe("NETWORK_ERROR");
  });
});

describe("router over real HTTP", () => {
  it("streams the first step's answer and says who served it", async () => {
    const deltas: string[] = [];

    const result = await runAi(task, { ...request, onDelta: (d) => deltas.push(d) });

    expect(result.text).toBe("Ciao, mondo");
    expect(deltas).toEqual(["Ciao", ", ", "mondo"]);
    expect(result.servedBy).toEqual({ accountId: "main", label: "Principale", kind: "openai_compatible", model: "test-model" });
    expect(result.attempts).toEqual([]);
    expect(backup.chats).toHaveLength(0);
    expect(useAiStatusStore.getState().notice).toBeNull();
  });

  it.each([
    [401, "AUTH_ERROR"],
    [429, "RATE_LIMITED"],
    [500, "NETWORK_ERROR"],
  ] as const)("falls back to the working server when the first answers %i", async (status, code) => {
    main.mode = status;

    const result = await runAi(task, request);

    expect(result.text).toBe("Ciao, mondo");
    expect(result.servedBy.accountId).toBe("backup");
    expect(result.attempts).toEqual([{ accountId: "main", model: "test-model", error: code }]);
    expect(main.chats).toHaveLength(1);
    expect(backup.chats).toHaveLength(1);

    const { last, notice } = useAiStatusStore.getState();
    expect(last).toMatchObject({ fellBack: true, firstLabel: "Principale", servedBy: { label: "Riserva" } });
    expect(notice).not.toBeNull();
  });

  it("leaves a failed account alone on the next request, and comes back to it when it is cleared", async () => {
    main.mode = 401;
    await runAi(task, request);
    main.mode = "ok";

    const second = await runAi(task, request);
    expect(second.servedBy.accountId).toBe("backup");
    expect(main.chats).toHaveLength(1);

    resetAiRouterState();
    const third = await runAi(task, request);
    expect(third.servedBy.accountId).toBe("main");
  });

  it("gives up on a server that accepts the request and never answers", async () => {
    main.mode = "hang";
    const started = Date.now();

    const result = await runAi(task, { ...request, timeoutMs: 250 });

    expect(result.servedBy.accountId).toBe("backup");
    expect(result.attempts).toEqual([{ accountId: "main", model: "test-model", error: "TIMEOUT" }]);
    expect(Date.now() - started).toBeLessThan(5_000);
    // The abandoned request is closed, not left open on the server.
    await vi.waitFor(() => expect(main.droppedByClient).toBe(1));
  });

  it("starts the answer over when a stream goes silent half way", async () => {
    main.mode = "stall";
    const events: string[] = [];

    const result = await runAi(task, {
      ...request,
      timeoutMs: 250,
      onDelta: (d) => events.push(d),
      onRestart: () => events.push("<restart>"),
    });

    expect(result.text).toBe("Ciao, mondo");
    expect(result.servedBy.accountId).toBe("backup");
    expect(result.attempts[0]?.error).toBe("TIMEOUT");
    expect(events).toEqual(["Ciao", "<restart>", "Ciao", ", ", "mondo"]);
  });

  it("stops at once when the caller cancels, without trying the next step", async () => {
    main.mode = "hang";
    const controller = new AbortController();
    const started = Date.now();

    const pending = runAi(task, { ...request, signal: controller.signal });
    await vi.waitFor(() => expect(main.chats).toHaveLength(1));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(backup.chats).toHaveLength(0);
    await vi.waitFor(() => expect(main.droppedByClient).toBe(1));
    // A cancelled request says nothing about the account: the next one tries it again.
    main.mode = "ok";
    expect((await runAi(task, request)).servedBy.accountId).toBe("main");
  });

  it("cancels in the middle of a stream", async () => {
    main.pieces = ["uno ", "due ", "tre ", "quattro ", "cinque"];
    const controller = new AbortController();
    const deltas: string[] = [];

    const pending = runAi(task, {
      ...request,
      signal: controller.signal,
      onDelta: (d) => {
        deltas.push(d);
        if (deltas.length === 2) controller.abort();
      },
    });

    await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
    expect(deltas).toEqual(["uno ", "due "]);
    expect(backup.chats).toHaveLength(0);
  });

  it("fails with the first step's reason, and every attempt, when no server works", async () => {
    main.mode = 401;
    backup.mode = 500;

    const error = await runAi(task, request).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AiError);
    const aiError = error as AiError;
    expect(aiError.code).toBe("AUTH_ERROR");
    expect(aiError.message).toBe("La chiave non è valida o è scaduta.");
    expect(aiError.message).not.toContain("Incorrect API key");
    expect(aiError.attempts).toEqual([
      { accountId: "main", model: "test-model", error: "AUTH_ERROR" },
      { accountId: "backup", model: "test-model", error: "NETWORK_ERROR" },
    ]);
  });

  it("reads a JSON answer that arrives in pieces", async () => {
    main.pieces = ['```json\n{"risposte": ["Sì", ', '"No"]}', "\n```"];

    const result = await runAiJson(task, request, (value) => {
      const replies = (value as { risposte?: unknown }).risposte;
      if (!Array.isArray(replies)) throw new Error("not a list");
      return replies as string[];
    });

    expect(result.value).toEqual(["Sì", "No"]);
  });

  it("serves automatic jobs only from the line for automatic jobs", async () => {
    const background = { feature: "integration", tier: "background" as const };

    await expect(runAi(background, request)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    expect(main.chats).toHaveLength(0);
    expect(backup.chats).toHaveLength(0);

    settings.set("ai_background_line", JSON.stringify([{ accountId: "backup", model: "test-model" }]));
    const result = await runAi(background, request);

    expect(result.servedBy.accountId).toBe("backup");
    expect(main.chats).toHaveLength(0);
  });
});
