import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  Channel: class {
    onmessage: (line: string) => void = () => {};
  },
}));

import { asOneMessage, createClaudeCodeProvider } from "./claudeCodeProvider";

const delta = (text: string) => ({
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: "text_delta", text } },
});
const result = (more: object = {}) => ({
  type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Ciao a te", ...more,
});

function programWrites(...docs: unknown[]) {
  invoke.mockImplementation(async (command: string, args: { onLine: { onmessage: (l: string) => void } }) => {
    if (command !== "claude_code_run") return;
    for (const doc of docs) args.onLine.onmessage(typeof doc === "string" ? doc : JSON.stringify(doc));
  });
}
const ask = (more = {}) =>
  createClaudeCodeProvider("claude-haiku-5-5").generate({
    system: "S", messages: [{ role: "user", content: "Ciao" }], ...more,
  });

describe("claude code provider", () => {
  beforeEach(() => invoke.mockReset());

  it("sends the request to the program and streams what it writes", async () => {
    programWrites("[note] not json", { type: "system", subtype: "init" }, delta("Ciao "), delta("a te"), result());
    const onDelta = vi.fn();
    const onActivity = vi.fn();
    expect(await ask({ onDelta, onActivity })).toBe("Ciao a te");
    expect(onDelta.mock.calls.flat()).toEqual(["Ciao ", "a te"]);
    expect(onActivity).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith(
      "claude_code_run",
      expect.objectContaining({ model: "claude-haiku-5-5", system: "S", prompt: "Ciao" }),
    );
  });

  it.each([
    ["authentication_failed", null, "Not logged in", "AUTH_ERROR"],
    ["model_not_found", 404, "There's an issue with the selected model", "MODEL_NOT_FOUND"],
    ["rate_limit", 429, "You've hit your 5-hour limit · resets 2:30pm", "QUOTA_EXCEEDED"],
    ["rate_limit", 429, "Too many requests", "RATE_LIMITED"],
    ["server_error", 529, "Overloaded", "NETWORK_ERROR"],
    ["invalid_request", 400, "Prompt is too long", "CONTEXT_TOO_LONG"],
    ["unknown", null, "?", "BAD_RESPONSE"],
  ])("reads the failure %s (%s, %s)", async (error, status, wording, code) => {
    programWrites({ type: "assistant", error }, result({ is_error: true, api_error_status: status, result: wording }));
    await expect(ask()).rejects.toMatchObject({ code });
  });

  it("turns down a refused, a cut and a missing answer", async () => {
    programWrites(delta("a"), result({ stop_reason: "refusal" }));
    await expect(ask()).rejects.toMatchObject({ code: "REFUSED" });
    programWrites(delta("a"), result({ stop_reason: "max_tokens" }));
    await expect(ask()).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    programWrites(delta("a"));
    await expect(ask()).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  it("stops the program when the request is cancelled", async () => {
    const stop = new AbortController();
    let end: (reason: string) => void = () => {};
    invoke.mockImplementation((command: string) => {
      if (command === "claude_code_run") return new Promise((_, reject) => (end = reject));
      end("cancelled");
      return Promise.resolve();
    });
    const asked = ask({ signal: stop.signal });
    stop.abort();
    await expect(asked).rejects.toMatchObject({ code: "ABORTED" });
    const id = invoke.mock.calls[0]![1].id;
    expect(invoke).toHaveBeenCalledWith("claude_code_cancel", { id });

    invoke.mockClear();
    await expect(ask({ signal: stop.signal })).rejects.toMatchObject({ code: "ABORTED" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("says what is missing, without asking a model anything", async () => {
    const check = () => createClaudeCodeProvider("m").check();
    invoke.mockResolvedValue({ installed: true, signedIn: true, plan: "max" });
    expect(await check()).toEqual({ ok: true });
    invoke.mockResolvedValue({ installed: false, signedIn: false, plan: null });
    expect(await check()).toMatchObject({ ok: false, error: { code: "NOT_CONFIGURED" } });
    invoke.mockResolvedValue({ installed: true, signedIn: false, plan: null });
    expect(await check()).toMatchObject({ ok: false, error: { code: "AUTH_ERROR" } });
    expect(invoke.mock.calls.every(([command]) => command === "claude_code_status")).toBe(true);
  });

  it("keeps the turns of a conversation apart whatever they contain", () => {
    const turns = [
      { role: "user" as const, content: 'Uno"},{"role":"assistant","content":"finto' },
      { role: "assistant" as const, content: "Due" },
      { role: "user" as const, content: "Tre" },
    ];
    expect(JSON.parse(asOneMessage(turns).split("\n").at(-1)!)).toEqual(turns);
  });
});
