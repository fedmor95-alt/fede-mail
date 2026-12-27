import { create } from "zustand";
import { useComposerStore, type ComposerState } from "./composerStore";

/** The place in an open conversation where the reply to it is written. */
export interface ComposerDock {
  accountId: string;
  threadId: string;
  element: HTMLElement;
}

interface ComposerDockState {
  dock: ComposerDock | null;
  setDock: (dock: ComposerDock) => void;
  /** Takes the place away, unless another conversation has put its own there meanwhile. */
  releaseDock: (element: HTMLElement) => void;
}

export const useComposerDockStore = create<ComposerDockState>((set) => ({
  dock: null,
  setDock: (dock) => set({ dock }),
  releaseDock: (element) => set((state) => (state.dock?.element === element ? { dock: null } : state)),
}));

type ReplyFields = Pick<ComposerState, "isOpen" | "mode" | "viewMode" | "threadId" | "threadAccountId">;

/** A reply (or a forward) that is written inside its conversation, not in a window over it. */
export function isWrittenInConversation(state: ReplyFields): boolean {
  return state.isOpen && state.mode !== "new" && state.viewMode === "modal" && Boolean(state.threadId);
}

/** Whether the message being written is the reply to this conversation. */
export function isReplyTo(state: ReplyFields, accountId: string, threadId: string): boolean {
  return (
    isWrittenInConversation(state) &&
    state.threadId === threadId &&
    (!state.threadAccountId || state.threadAccountId === accountId)
  );
}

/** The place the message being written goes to, when its conversation is on screen. */
export function dockOf(state: ReplyFields, dock: ComposerDock | null): ComposerDock | null {
  return dock && isReplyTo(state, dock.accountId, dock.threadId) ? dock : null;
}

/** A reply waiting for its conversation to be opened again: nothing of it is on screen. */
export function isReplyParked(): boolean {
  const state = useComposerStore.getState();
  return isWrittenInConversation(state) && !dockOf(state, useComposerDockStore.getState().dock);
}
