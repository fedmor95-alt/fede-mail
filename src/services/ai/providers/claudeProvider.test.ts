import { describe, it, expect, beforeEach, vi } from "vitest";

const mockStream = vi.fn();
const mockModelsList = vi.fn();
const constructed: unknown[] = [];

vi.mock("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    beta = { messages: { stream: mockStream } };
    models = { list: mockModelsList };
    constructor(opts: unknown) {
      constructed.push(opts);
    }
  },
}));

import { createClaudeProvider } from "./claudeProvider";
import { AiError } from "../errors";

interface FakeMessage {
  stop_reason: string;
  content: { type: string; text?: string }[];
}

/** A stream that emits the given text pieces, then resolves with `final`. */
function fakeStream(deltas: string[], final: FakeMessage | Error) {
  const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
  return {
    on(event: string, cb: (...args: unknown[]) => void) {
      (handlers[event] ??= []).push(cb);
      return this;
    },
    async finalMessage() {
      for (const d of deltas) {
        for (const cb of handlers.streamEvent ?? []) cb({ type: "content_block_delta" });
        for (const cb of handlers.text ?? []) cb(d, d);
      }
      if (final instanceof Error) throw final;
      return final;
    },
  };
}

function textMessage(text: string, stop = "end_turn"): FakeMessage {
  return { stop_reason: stop, content: [{ type: "thinking" }, { type: "text", text }] };
}

describe("claudeProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    constructed.length = 0;
  });

  it("streams deltas and returns the full text", async () => {
    mockStream.mockReturnValue(fakeStream(["Ciao ", "mondo"], textMessage("Ciao mondo")));
    const deltas: string[] = [];
    const activity = vi.fn();

    const text = await createClaudeProvider("sk-ant", "claude-haiku-5-5").generate({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      onDelta: (d) => deltas.push(d),
      onActivity: activity,
    });

    expect(text).toBe("Ciao mondo");
    expect(deltas).toEqual(["Ciao ", "mondo"]);
    expect(activity).toHaveBeenCalled();
  });

  it("sends the whole conversation, low effort and the answer budget plus reasoning headroom", async () => {
    mockStream.mockReturnValue(fakeStream([], textMessage("ok")));
    const controller = new AbortController();

    await createClaudeProvider("sk-ant", "claude-haiku-5-5").generate({
      system: "be brief",
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
        { role: "user", content: "c" },
      ],
      maxTokens: 300,
      signal: controller.signal,
    });

    const [body, options] = mockStream.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.max_tokens).toBe(300 + 4096);
    expect(body.system).toBe("be brief");
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.messages).toEqual([
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
    ]);
    expect(body.fallbacks).toBeUndefined();
    expect(options.signal).toBe(controller.signal);
  });

  it("uses the default answer budget when none is given", async () => {
    mockStream.mockReturnValue(fakeStream([], textMessage("ok")));
    await createClaudeProvider("k", "claude-haiku-5-5").generate({ system: "", messages: [] });
    expect((mockStream.mock.calls[0] as [Record<string, unknown>])[0].max_tokens).toBe(1024 + 4096);
  });

  it("asks for the server-side fallback only on Opus and Sonnet", async () => {
    mockStream.mockReturnValue(fakeStream([], textMessage("ok")));
    await createClaudeProvider("k", "claude-sonnet-5-6").generate({ system: "", messages: [] });
    await createClaudeProvider("k", "claude-opus-5-6").generate({ system: "", messages: [] });

    for (const call of mockStream.mock.calls as [Record<string, unknown>][]) {
      expect(call[0].fallbacks).toBe("default");
      expect(call[0].betas).toEqual(["server-side-fallback-2026-07-01"]);
    }
  });

  it.each(["max_tokens", "model_context_window_exceeded"])(
    "does not pass off an answer cut short (%s) as a whole one",
    async (stop) => {
      mockStream.mockReturnValue(fakeStream(["A meta"], textMessage("A meta", stop)));

      await expect(
        createClaudeProvider("k", "claude-haiku-5-5").generate({ system: "", messages: [], onDelta: () => {} }),
      ).rejects.toMatchObject({ code: "BAD_RESPONSE", message: expect.stringContaining("interrotta") });
    },
  );

  it("throws REFUSED when the model declines, even after streaming text", async () => {
    mockStream.mockReturnValue(fakeStream(["Parte "], { stop_reason: "refusal", content: [] }));
    const deltas: string[] = [];

    const promise = createClaudeProvider("k", "claude-opus-5-6").generate({
      system: "",
      messages: [],
      onDelta: (d) => deltas.push(d),
    });

    await expect(promise).rejects.toMatchObject({ name: "AiError", code: "REFUSED" });
    expect(deltas).toEqual(["Parte "]);
  });

  it("classifies SDK errors by status", async () => {
    mockStream.mockReturnValue(fakeStream([], Object.assign(new Error("invalid x-api-key"), { status: 401 })));
    await expect(
      createClaudeProvider("bad", "claude-haiku-5-5").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "AUTH_ERROR" });

    mockStream.mockReturnValue(fakeStream([], Object.assign(new Error("overloaded"), { status: 529 })));
    await expect(
      createClaudeProvider("k", "claude-haiku-5-5").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("reports ABORTED when the caller's signal fired", async () => {
    const controller = new AbortController();
    controller.abort();
    mockStream.mockReturnValue(fakeStream([], new Error("Request was aborted.")));

    await expect(
      createClaudeProvider("k", "claude-haiku-5-5").generate({ system: "", messages: [], signal: controller.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("turns off SDK retries so the fallback line decides", () => {
    createClaudeProvider("sk-ant", "claude-haiku-5-5");
    expect(constructed[0]).toMatchObject({ apiKey: "sk-ant", maxRetries: 0 });
  });

  it("lists the models that are not retired", async () => {
    mockModelsList.mockReturnValue(
      (async function* () {
        yield { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", lifecycle: "active" };
        yield { id: "claude-old", display_name: "Old", lifecycle: "retired" };
        yield { id: "claude-x", display_name: "", lifecycle: "deprecated" };
      })(),
    );

    const models = await createClaudeProvider("k", "m").listModels();

    expect(models).toEqual([
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { id: "claude-x", label: "claude-x" },
    ]);
  });

  it("checks the account by listing models, without a completion", async () => {
    mockModelsList.mockResolvedValue({ data: [] });
    expect(await createClaudeProvider("k", "m").check()).toEqual({ ok: true });
    expect(mockStream).not.toHaveBeenCalled();

    mockModelsList.mockRejectedValue(Object.assign(new Error("nope"), { status: 401 }));
    const result = await createClaudeProvider("k", "m").check();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(AiError);
      expect(result.error.code).toBe("AUTH_ERROR");
    }
  });
});
