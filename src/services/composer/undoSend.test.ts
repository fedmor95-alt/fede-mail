import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./composerWindow", () => ({ openComposerWindow: vi.fn(async () => {}) }));

import { useComposerStore } from "@/stores/composerStore";
import { finishSending, sendWithUndo, undoSend } from "./undoSend";

const store = () => useComposerStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  useComposerStore.setState({ undoSendTimer: null, undoSendReopen: null, undoSendVisible: false });
});
afterEach(() => vi.useRealTimers());

describe("a message that can be stopped for a few seconds", () => {
  it("leaves when nobody stops it", async () => {
    const send = vi.fn(async () => {});
    sendWithUndo(5000, send, vi.fn());
    expect(store().undoSendVisible).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);

    expect(send).toHaveBeenCalledTimes(1);
    expect(store().undoSendVisible).toBe(false);
  });

  it("is not opened again once it is leaving: it would be sent twice", async () => {
    let finish = () => {};
    const reopen = vi.fn();
    sendWithUndo(5000, () => new Promise<void>((resolve) => { finish = resolve; }), reopen);
    await vi.advanceTimersByTimeAsync(5000);

    undoSend();

    expect(reopen).not.toHaveBeenCalled();
    expect(store().undoSendVisible).toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(store().undoSendVisible).toBe(false);
  });

  it("can still be stopped after the one sent just before it has left", async () => {
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    const reopen = vi.fn();
    sendWithUndo(5000, first, vi.fn());
    await vi.advanceTimersByTimeAsync(3000);
    sendWithUndo(5000, second, reopen);
    await vi.advanceTimersByTimeAsync(2500);
    expect(first).toHaveBeenCalledTimes(1);
    expect(store().undoSendVisible).toBe(true);

    undoSend();
    await vi.advanceTimersByTimeAsync(9000);

    expect(reopen).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it("leaves at once, and only once, when the app is closed", async () => {
    let finish = () => {};
    const send = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const other = vi.fn(async () => {});
    sendWithUndo(5000, other, vi.fn());
    sendWithUndo(5000, send, vi.fn());
    const done = vi.fn();
    void finishSending().then(done);
    await vi.advanceTimersByTimeAsync(9000);

    expect(other).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalled();
  });

  it("does not leave on closing after it was stopped", async () => {
    const send = vi.fn(async () => {});
    sendWithUndo(5000, send, vi.fn());
    undoSend();
    await finishSending();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the app from quitting until it has left or is stopped", async () => {
    invoke.mockClear();
    sendWithUndo(5000, vi.fn(async () => {}), vi.fn());
    expect(invoke.mock.calls).toEqual([["hold_quit"]]);
    undoSend();
    expect(invoke.mock.calls).toEqual([["hold_quit"], ["release_quit"]]);
    sendWithUndo(5000, vi.fn(async () => { throw new Error("rete"); }), vi.fn());
    vi.spyOn(console, "error").mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(5000);
    expect(invoke.mock.calls.slice(2)).toEqual([["hold_quit"], ["release_quit"]]);
  });
});
