import { describe, it, expect, beforeEach } from "vitest";
import {
  MAX_CHATS,
  MAX_TURNS_PER_CHAT,
  assistantChatKey,
  assistantTurns,
  resetAssistantStore,
  useAssistantStore,
} from "./assistantStore";

const store = () => useAssistantStore.getState();
const turns = (key: string) => assistantTurns(store(), key);

beforeEach(() => {
  resetAssistantStore();
});

describe("assistantChatKey", () => {
  it("tells apart conversations, accounts and the chat about the mailbox", () => {
    const keys = [
      assistantChatKey("acc-1", "t-1"),
      assistantChatKey("acc-1", "t-2"),
      assistantChatKey("acc-2", "t-1"),
      assistantChatKey("acc-1", null),
      assistantChatKey("acc-2", null),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    // A conversation whose id happens to be "mailbox" is not the mailbox chat.
    expect(assistantChatKey("acc-1", "mailbox")).not.toBe(assistantChatKey("acc-1", null));
  });
});

describe("a chat per conversation", () => {
  it("keeps each conversation's questions apart, oldest first", () => {
    const a = assistantChatKey("acc-1", "t-a");
    const b = assistantChatKey("acc-1", "t-b");
    const first = store().ask(a, "Riassumi", "answer");
    store().ask(b, "Prepara una risposta", "draft");
    const second = store().ask(a, "Quanto costa?", "answer");

    expect(turns(a).map((t) => [t.id, t.question])).toEqual([
      [first, "Riassumi"],
      [second, "Quanto costa?"],
    ]);
    expect(turns(b).map((t) => [t.question, t.intent])).toEqual([["Prepara una risposta", "draft"]]);
    expect(turns(assistantChatKey("acc-1", "t-none"))).toEqual([]);
  });

  it("starts a turn at work, with nothing answered yet", () => {
    const key = assistantChatKey("acc-1", "t-a");
    const id = store().ask(key, "Riassumi", "answer");
    expect(turns(key)[0]).toMatchObject({
      id,
      status: "working",
      phase: null,
      answer: "",
      sources: [],
      cited: [],
      searchedMailbox: false,
      error: null,
      servedBy: null,
      fellBack: false,
    });
  });

  it("fills the answer as it arrives and lets it be started over", () => {
    const key = assistantChatKey("acc-1", "t-a");
    const id = store().ask(key, "Riassumi", "answer");
    store().appendAnswer(key, id, "Giulia ");
    store().appendAnswer(key, id, "manda un preventivo.");
    expect(turns(key)[0]?.answer).toBe("Giulia manda un preventivo.");

    store().patchTurn(key, id, { answer: "" });
    store().appendAnswer(key, id, "Da capo.");
    store().patchTurn(key, id, { status: "done", phase: null });
    expect(turns(key)[0]).toMatchObject({ answer: "Da capo.", status: "done" });
  });

  it("ignores what is written to a turn that is no longer there", () => {
    const key = assistantChatKey("acc-1", "t-a");
    const id = store().ask(key, "Riassumi", "answer");
    const before = store().chats;
    store().appendAnswer(key, "turn-gone", "x");
    store().patchTurn("no-such-chat", id, { status: "done" });
    store().appendAnswer(key, id, "");
    expect(store().chats).toBe(before);
  });

  it("removes a turn, and the chat with its last one", () => {
    const key = assistantChatKey("acc-1", "t-a");
    const first = store().ask(key, "Uno", "answer");
    const second = store().ask(key, "Due", "answer");
    store().removeTurn(key, first);
    expect(turns(key).map((t) => t.id)).toEqual([second]);
    store().removeTurn(key, second);
    expect(key in store().chats).toBe(false);
  });

  it("empties one chat without touching the others", () => {
    const a = assistantChatKey("acc-1", "t-a");
    const b = assistantChatKey("acc-1", "t-b");
    store().ask(a, "Uno", "answer");
    store().ask(b, "Due", "answer");
    store().clearChat(a);
    expect(turns(a)).toEqual([]);
    expect(turns(b)).toHaveLength(1);
  });
});

describe("limits", () => {
  it("keeps only the most recent questions of a chat", () => {
    const key = assistantChatKey("acc-1", "t-a");
    for (let i = 1; i <= MAX_TURNS_PER_CHAT + 4; i++) {
      const id = store().ask(key, `Domanda ${i}`, "answer");
      store().patchTurn(key, id, { status: "done" });
    }
    const kept = turns(key);
    expect(kept).toHaveLength(MAX_TURNS_PER_CHAT);
    expect(kept[0]?.question).toBe("Domanda 5");
    expect(kept[kept.length - 1]?.question).toBe(`Domanda ${MAX_TURNS_PER_CHAT + 4}`);
  });

  it("forgets the chats used longest ago", () => {
    for (let i = 1; i <= MAX_CHATS; i++) {
      const key = assistantChatKey("acc-1", `t-${i}`);
      store().patchTurn(key, store().ask(key, "Riassumi", "answer"), { status: "done" });
    }
    // The first chat is used again: it becomes the most recent one.
    const first = assistantChatKey("acc-1", "t-1");
    store().patchTurn(first, store().ask(first, "Ancora", "answer"), { status: "done" });

    const extra = assistantChatKey("acc-1", "t-new");
    store().ask(extra, "Riassumi", "answer");

    expect(Object.keys(store().chats)).toHaveLength(MAX_CHATS);
    expect(turns(first)).toHaveLength(2);
    expect(turns(extra)).toHaveLength(1);
    // The second chat was the one used longest ago.
    expect(assistantChatKey("acc-1", "t-2") in store().chats).toBe(false);
    expect(assistantChatKey("acc-1", "t-3") in store().chats).toBe(true);
  });

  it("never forgets a chat whose answer is on its way", () => {
    const busy = assistantChatKey("acc-1", "t-busy");
    store().ask(busy, "Riassumi", "answer");
    for (let i = 1; i <= MAX_CHATS + 3; i++) {
      const key = assistantChatKey("acc-1", `t-${i}`);
      store().patchTurn(key, store().ask(key, "Riassumi", "answer"), { status: "done" });
    }
    expect(turns(busy)).toHaveLength(1);
    expect(Object.keys(store().chats)).toHaveLength(MAX_CHATS);
  });

  it("does not reorder chats while an answer is streamed", () => {
    const a = assistantChatKey("acc-1", "t-a");
    const b = assistantChatKey("acc-1", "t-b");
    const id = store().ask(a, "Uno", "answer");
    store().ask(b, "Due", "answer");
    store().appendAnswer(a, id, "testo");
    expect(Object.keys(store().chats)).toEqual([a, b]);
  });
});
