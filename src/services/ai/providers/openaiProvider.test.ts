import { describe, it, expect, beforeEach, vi } from "vitest";

const mockCreate = vi.fn();
const mockModelsList = vi.fn();
const constructed: unknown[] = [];

vi.mock("openai", () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mockCreate } };
    models = { list: mockModelsList };
    constructor(opts: unknown) {
      constructed.push(opts);
    }
  },
}));

import { createOpenAIProvider } from "./openaiProvider";

function chunks(...items: unknown[]) {
  return (async function* () {
    for (const item of items) yield item;
  })();
}

function delta(content: string) {
  return { choices: [{ delta: { content }, finish_reason: null }] };
}

describe("openaiProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    constructed.length = 0;
  });

  it("streams deltas when the caller listens", async () => {
    mockCreate.mockResolvedValue(chunks(delta("Buon"), { choices: [] }, delta("giorno")));
    const deltas: string[] = [];

    const text = await createOpenAIProvider("sk", "gpt-6-luna").generate({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      onDelta: (d) => deltas.push(d),
    });

    expect(text).toBe("Buongiorno");
    expect(deltas).toEqual(["Buon", "giorno"]);
    expect((mockCreate.mock.calls[0] as [Record<string, unknown>])[0].stream).toBe(true);
  });

  it("uses max_completion_tokens with headroom, never max_tokens", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: "ok" } }] });

    const text = await createOpenAIProvider("sk", "gpt-6-luna").generate({
      system: "sys",
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
      ],
      maxTokens: 200,
    });

    const [body] = mockCreate.mock.calls[0] as [Record<string, unknown>];
    expect(text).toBe("ok");
    expect(body.max_completion_tokens).toBe(200 + 4096);
    expect(body.max_tokens).toBeUndefined();
    expect(body.stream).toBeUndefined();
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
    ]);
  });

  // Left out, these models think at medium effort: slower and dearer for a two-line reply.
  it("asks the curated models for little reasoning, and says nothing to the others", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: "ok" } }] });
    const effortFor = async (model: string) => {
      mockCreate.mockClear();
      await createOpenAIProvider("sk", model).generate({ system: "", messages: [] });
      return (mockCreate.mock.calls[0] as [Record<string, unknown>])[0];
    };

    expect((await effortFor("gpt-6-luna")).reasoning_effort).toBe("low");
    expect("reasoning_effort" in (await effortFor("gpt-4.1-something-older"))).toBe(false);
  });

  it("asks for JSON mode only when the prompt talks about JSON", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: "{}" } }] });
    const provider = createOpenAIProvider("sk", "gpt-6-luna");

    await provider.generate({ system: "Answer with a JSON object", messages: [], json: true });
    await provider.generate({ system: "Answer briefly", messages: [], json: true });

    const bodies = (mockCreate.mock.calls as [Record<string, unknown>][]).map((c) => c[0]);
    expect(bodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(bodies[1]?.response_format).toBeUndefined();
  });

  it("throws REFUSED on a refusal or a content filter stop", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: null, refusal: "no" } }] });
    await expect(
      createOpenAIProvider("sk", "m").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "REFUSED" });

    mockCreate.mockResolvedValue(chunks(delta("x"), { choices: [{ delta: {}, finish_reason: "content_filter" }] }));
    await expect(
      createOpenAIProvider("sk", "m").generate({ system: "", messages: [], onDelta: () => {} }),
    ).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("does not pass off an answer cut at the length limit as a whole one", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: "A meta" }, finish_reason: "length" }] });
    await expect(
      createOpenAIProvider("sk", "m").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "BAD_RESPONSE", message: expect.stringContaining("interrotta") });

    mockCreate.mockResolvedValue(chunks(delta("A meta"), { choices: [{ delta: {}, finish_reason: "length" }] }));
    await expect(
      createOpenAIProvider("sk", "m").generate({ system: "", messages: [], onDelta: () => {} }),
    ).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  it("classifies errors by status and code", async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error("quota"), { status: 429, code: "insufficient_quota" }));
    await expect(
      createOpenAIProvider("sk", "m").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });

    mockCreate.mockRejectedValue(Object.assign(new Error("no such model"), { status: 404 }));
    await expect(
      createOpenAIProvider("sk", "m").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
  });

  it("reports ABORTED when the caller's signal fired", async () => {
    const controller = new AbortController();
    controller.abort();
    mockCreate.mockRejectedValue(new Error("Request was aborted."));

    await expect(
      createOpenAIProvider("sk", "m").generate({ system: "", messages: [], signal: controller.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("lists chat models only and checks without a completion", async () => {
    mockModelsList.mockReturnValue(
      chunks({ id: "gpt-6-luna" }, { id: "text-embedding-4" }, { id: "gpt-6.2-sol" }, { id: "whisper-2" }),
    );
    expect(await createOpenAIProvider("sk", "m").listModels()).toEqual([
      { id: "gpt-6-luna", label: "gpt-6-luna" },
      { id: "gpt-6.2-sol", label: "gpt-6.2-sol" },
    ]);

    mockModelsList.mockResolvedValue({ data: [] });
    expect(await createOpenAIProvider("sk", "m").check()).toEqual({ ok: true });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(constructed[0]).toMatchObject({ apiKey: "sk", maxRetries: 0 });
  });
});
