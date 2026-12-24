import { describe, it, expect, beforeEach } from "vitest";
import { IDLE_TRANSLATION, translationStateKey, useTranslationStore } from "./translationStore";

const state = () => useTranslationStore.getState();

beforeEach(() => {
  useTranslationStore.setState({ byMessage: {} });
});

describe("translationStore", () => {
  it("keys a message by its account and id", () => {
    expect(translationStateKey("acc-1", "msg-1")).not.toBe(translationStateKey("acc-2", "msg-1"));
    expect(translationStateKey("acc-1", "msg-1")).toBe(translationStateKey("acc-1", "msg-1"));
  });

  it("starts a message from the idle state and merges later changes", () => {
    state().update("k", { status: "translating", targetLang: "it" });
    expect(state().byMessage.k).toEqual({ ...IDLE_TRANSLATION, status: "translating", targetLang: "it" });

    state().update("k", { progress: { done: 1, total: 3 } });
    expect(state().byMessage.k).toMatchObject({ status: "translating", targetLang: "it", progress: { done: 1, total: 3 } });
    expect(IDLE_TRANSLATION.status).toBe("idle");
  });

  it("keeps messages apart and forgets one on reset", () => {
    state().update("a", { dismissed: true });
    state().update("b", { showOriginal: true });
    expect(state().byMessage.a?.dismissed).toBe(true);
    expect(state().byMessage.b?.dismissed).toBe(false);

    state().reset("a");
    expect(state().byMessage.a).toBeUndefined();
    expect(state().byMessage.b?.showOriginal).toBe(true);

    const before = state().byMessage;
    state().reset("missing");
    expect(state().byMessage).toBe(before);
  });

  it("drops the oldest messages past the limit, but never one being translated", () => {
    state().update("running", { status: "translating" });
    for (let i = 0; i < 70; i++) state().update(`m${i}`, { status: "done" });

    const keys = Object.keys(state().byMessage);
    expect(keys.length).toBeLessThanOrEqual(61);
    expect(keys).toContain("running");
    expect(keys).not.toContain("m0");
    expect(keys).toContain("m69");

    // Touching a message makes it recent again.
    state().update("m20", { showOriginal: true });
    for (let i = 70; i < 100; i++) state().update(`m${i}`, { status: "done" });
    expect(Object.keys(state().byMessage)).toContain("m20");
  });
});
