import { create } from "zustand";
import type { AssistantIntent, AssistantPhase, AssistantSource } from "@/services/ai/assistant";

/**
 * The chats with the assistant: one per conversation (and one per account
 * for the chat about the mailbox alone). Kept outside the thread view, which
 * is rebuilt at every thread change, so that coming back to a conversation
 * shows its chat again. In memory only: nothing is written to disk.
 */

export type AssistantTurnStatus = "working" | "done" | "stopped" | "error";

/** One question and what was answered to it. */
export interface AssistantTurn {
  id: string;
  question: string;
  intent: AssistantIntent;
  status: AssistantTurnStatus;
  /** What the assistant is doing, while working. */
  phase: AssistantPhase | null;
  /** The answer: what has arrived so far while working, the whole of it once done. */
  answer: string;
  /** The mail found in the mailbox for this answer, numbered. */
  sources: AssistantSource[];
  /** The numbers the answer cites, in the order they first appear. */
  cited: number[];
  searchedMailbox: boolean;
  /** The Italian sentence to show when the answer failed. */
  error: string | null;
  /** True when that error is put right in the AI settings. */
  errorInSettings?: boolean;
  servedBy: { label: string; model: string } | null;
  /** The sentence that says another model answered in place of the first one, or null. */
  fallbackNote: string | null;
  createdAt: number;
}

/** A chat keeps its most recent questions only. */
export const MAX_TURNS_PER_CHAT = 30;
/** Only the chats used most recently are kept. */
export const MAX_CHATS = 25;

const MAILBOX = "\u0000mailbox";

/** The chat of a conversation; with no conversation, the account's chat about the mailbox. */
export function assistantChatKey(accountId: string, threadId: string | null): string {
  return `${accountId}\u0000${threadId ?? MAILBOX}`;
}

/**
 * Left behind when a source of an answer is opened in the reading pane: the
 * chat the answer is in goes out of view, and this is the way back to it.
 */
export interface AssistantTrail {
  /** The chat the answer is in. */
  from: { accountId: string; threadId: string | null };
  /** The answer whose source was opened. */
  turnId: string;
  /** The conversation that was opened from it. */
  at: { accountId: string; threadId: string };
}

let nextTurn = 0;

interface AssistantStoreState {
  chats: Record<string, AssistantTurn[]>;
  /** What was typed in a chat and not sent yet: the panel is rebuilt at every change of conversation or tab. */
  inputs: Record<string, string>;
  trail: AssistantTrail | null;
  /** Adds a question to a chat (which becomes the most recent one) and returns the new turn's id. */
  ask: (key: string, question: string, intent: AssistantIntent) => string;
  /** Changes a turn; nothing happens when the turn is no longer there. */
  patchTurn: (key: string, turnId: string, patch: Partial<Omit<AssistantTurn, "id">>) => void;
  /** Adds a piece of the answer as it arrives. */
  appendAnswer: (key: string, turnId: string, delta: string) => void;
  removeTurn: (key: string, turnId: string) => void;
  clearChat: (key: string) => void;
  setInput: (key: string, text: string) => void;
  setTrail: (trail: AssistantTrail | null) => void;
}

function isWorking(turns: AssistantTurn[] | undefined): boolean {
  return turns?.some((t) => t.status === "working") ?? false;
}

function withTurn(
  chats: Record<string, AssistantTurn[]>,
  key: string,
  turnId: string,
  change: (turn: AssistantTurn) => AssistantTurn,
): Record<string, AssistantTurn[]> | null {
  const turns = chats[key];
  const index = turns?.findIndex((t) => t.id === turnId) ?? -1;
  const turn = turns?.[index];
  if (!turns || !turn) return null;
  const next = [...turns];
  next[index] = change(turn);
  // Same key, same place: only a new question makes a chat the most recent.
  return { ...chats, [key]: next };
}

/** The trail, unless it leads back to a chat that is gone. */
function trailWithout(trail: AssistantTrail | null, key: string): AssistantTrail | null {
  return trail && assistantChatKey(trail.from.accountId, trail.from.threadId) === key ? null : trail;
}

export const useAssistantStore = create<AssistantStoreState>((set) => ({
  chats: {},
  inputs: {},
  trail: null,

  ask: (key, question, intent) => {
    const id = `turn-${++nextTurn}`;
    const turn: AssistantTurn = {
      id,
      question,
      intent,
      status: "working",
      phase: null,
      answer: "",
      sources: [],
      cited: [],
      searchedMailbox: false,
      error: null,
      servedBy: null,
      fallbackNote: null,
      createdAt: Date.now(),
    };
    set((state) => {
      const { [key]: previous, ...others } = state.chats;
      const turns = [...(previous ?? []), turn];
      // Written last, so the chats used longest ago are the first keys.
      const chats = { ...others, [key]: turns.slice(Math.max(0, turns.length - MAX_TURNS_PER_CHAT)) };
      let extra = Object.keys(chats).length - MAX_CHATS;
      let trail = state.trail;
      for (const old of Object.keys(chats)) {
        if (extra <= 0) break;
        // Never the one being written, or one whose answer is on its way.
        if (old === key || isWorking(chats[old])) continue;
        delete chats[old];
        trail = trailWithout(trail, old);
        extra--;
      }
      return { chats, trail };
    });
    return id;
  },

  patchTurn: (key, turnId, patch) =>
    set((state) => {
      const chats = withTurn(state.chats, key, turnId, (turn) => ({ ...turn, ...patch }));
      return chats ? { chats } : state;
    }),

  appendAnswer: (key, turnId, delta) =>
    set((state) => {
      if (!delta) return state;
      const chats = withTurn(state.chats, key, turnId, (turn) => ({ ...turn, answer: turn.answer + delta }));
      return chats ? { chats } : state;
    }),

  removeTurn: (key, turnId) =>
    set((state) => {
      const turns = state.chats[key];
      if (!turns?.some((t) => t.id === turnId)) return state;
      const left = turns.filter((t) => t.id !== turnId);
      if (left.length > 0) return { chats: { ...state.chats, [key]: left } };
      const { [key]: _removed, ...chats } = state.chats;
      return { chats };
    }),

  clearChat: (key) =>
    set((state) => {
      if (!(key in state.chats)) return state;
      const { [key]: _removed, ...chats } = state.chats;
      return { chats, trail: trailWithout(state.trail, key) };
    }),

  setInput: (key, text) =>
    set((state) => {
      if ((state.inputs[key] ?? "") === text) return state;
      const { [key]: _previous, ...others } = state.inputs;
      if (!text) return { inputs: others };
      // Written last: the texts left longest ago are the first keys, and the first to go.
      const inputs = { ...others, [key]: text };
      const keys = Object.keys(inputs);
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_CHATS))) delete inputs[old];
      return { inputs };
    }),

  setTrail: (trail) => set({ trail }),
}));

const NO_TURNS: AssistantTurn[] = [];

/** The turns of a chat, oldest first (the same empty list when there are none). */
export function assistantTurns(state: Pick<AssistantStoreState, "chats">, key: string): AssistantTurn[] {
  return state.chats[key] ?? NO_TURNS;
}

/** Empties the store (tests). */
export function resetAssistantStore(): void {
  nextTurn = 0;
  useAssistantStore.setState({ chats: {}, inputs: {}, trail: null });
}
