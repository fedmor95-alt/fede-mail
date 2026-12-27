import { describe, it, expect, beforeEach } from "vitest";
import { IDLE_TRANSLATION, keepTranslationState, translationStateKey, useTranslationStore } from "./translationStore";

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

  it("never drops a message that is on screen, however many come after it", () => {
    const releases = Array.from({ length: 65 }, (_, i) => keepTranslationState(`shown${i}`));
    for (let i = 0; i < 65; i++) state().update(`shown${i}`, { status: "done" });
    for (let i = 0; i < 30; i++) state().update(`other${i}`, { status: "done" });

    let keys = Object.keys(state().byMessage);
    for (let i = 0; i < 65; i++) expect(keys).toContain(`shown${i}`);
    // The ones nobody is looking at make room instead.
    expect(keys).not.toContain("other0");
    expect(keys).toContain("other29");

    // Shown twice (two views of the same message), closed once: still on screen.
    const second = keepTranslationState("shown0");
    releases[0]!();
    releases[0]!();
    state().update("later", { status: "done" });
    expect(Object.keys(state().byMessage)).toContain("shown0");

    // Once they are closed they can go like any other.
    second();
    for (const release of releases) release();
    for (let i = 0; i < 70; i++) state().update(`new${i}`, { status: "done" });
    keys = Object.keys(state().byMessage);
    expect(keys.length).toBeLessThanOrEqual(60);
    expect(keys).not.toContain("shown0");
    expect(keys).not.toContain("shown64");
  });
});
