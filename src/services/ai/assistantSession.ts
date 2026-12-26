import { getAliasesForAccount } from "@/services/db/sendAsAliases";
import type { DbMessage } from "@/services/db/messages";
import { useAccountStore } from "@/stores/accountStore";
import { assistantChatKey, assistantTurns, useAssistantStore, type AssistantTurn } from "@/stores/assistantStore";
import {
  answerAssistant,
  resolveAssistantIntent,
  type AssistantExchange,
  type AssistantIntent,
  type AssistantUser,
} from "./assistant";
import { AiError, aiErrorMessage, isFixedInAiSettings } from "./errors";

/**
 * Runs the questions asked in the assistant's chats. It lives outside the
 * panel on purpose: an answer keeps arriving in its chat when the user moves
 * to another conversation, and is there when they come back.
 */

/** Which chat: the conversation it is about, or the account's mailbox when there is none. */
export interface AssistantChatRef {
  accountId: string;
  threadId: string | null;
  /** The conversation's messages, when the caller already has them loaded. */
  messages?: DbMessage[];
}

/** The answer on its way in each chat: one at a time. */
const running = new Map<string, { turnId: string; controller: AbortController }>();

export function isAssistantBusy(chat: Pick<AssistantChatRef, "accountId" | "threadId">): boolean {
  return running.has(assistantChatKey(chat.accountId, chat.threadId));
}

/** Who the user is in this account: the name and every address they write from. */
export async function loadAssistantUser(accountId: string): Promise<AssistantUser> {
  const account = useAccountStore.getState().accounts.find((a) => a.id === accountId);
  const addresses = account?.email ? [account.email] : [];
  try {
    for (const alias of await getAliasesForAccount(accountId)) {
      if (alias.email && !addresses.some((a) => a.toLowerCase() === alias.email.toLowerCase())) {
        addresses.push(alias.email);
      }
    }
  } catch {
    // the account's own address is enough
  }
  return { name: account?.displayName ?? null, addresses };
}

function answered(turns: AssistantTurn[]): AssistantExchange[] {
  return turns
    .filter((t) => t.status === "done" && t.answer.trim())
    .map((t) => ({ question: t.question, answer: t.answer, sources: t.sources, searchedMailbox: t.searchedMailbox }));
}

/**
 * Asks a question in a chat. The turn appears in the store at once and is
 * filled as the answer arrives; a failure ends as the turn's own error, so
 * this never throws. Nothing happens while another answer is on its way.
 */
export async function askAssistant(
  chat: AssistantChatRef,
  question: string,
  options: { intent?: AssistantIntent } = {},
): Promise<void> {
  const asked = question.trim();
  const key = assistantChatKey(chat.accountId, chat.threadId);
  if (!asked || running.has(key)) return;

  const store = useAssistantStore.getState();
  const before = assistantTurns(store, key);
  const history = answered(before);
  const previous = [...before].reverse().find((t) => t.status === "done")?.intent ?? null;
  const intent: AssistantIntent =
    chat.threadId === null ? "answer" : (options.intent ?? resolveAssistantIntent(asked, previous));

  const turnId = store.ask(key, asked, intent);
  const controller = new AbortController();
  running.set(key, { turnId, controller });
  const { patchTurn, appendAnswer } = useAssistantStore.getState();
  // Nothing is written to the turn once it was stopped.
  const live = () => !controller.signal.aborted;

  try {
    const user = await loadAssistantUser(chat.accountId);
    const result = await answerAssistant(
      { question: asked, accountId: chat.accountId, threadId: chat.threadId, messages: chat.messages, history, user, intent },
      {
        signal: controller.signal,
        onDelta: (delta) => {
          if (live()) appendAnswer(key, turnId, delta);
        },
        onRestart: () => {
          if (live()) patchTurn(key, turnId, { answer: "" });
        },
        onPhase: (phase) => {
          if (live()) patchTurn(key, turnId, { phase });
        },
        onSources: (sources, searched) => {
          if (live()) patchTurn(key, turnId, { sources, searchedMailbox: searched });
        },
      },
    );
    if (!live()) return;
    patchTurn(key, turnId, {
      status: "done",
      phase: null,
      answer: result.text,
      intent: result.intent,
      sources: result.sources,
      cited: result.cited,
      searchedMailbox: result.searchedMailbox,
      servedBy: result.servedBy,
      fallbackNote: result.fallbackNote,
      error: null,
    });
  } catch (err) {
    if (controller.signal.aborted || (err instanceof AiError && err.code === "ABORTED")) {
      // What had arrived stays, marked as interrupted.
      patchTurn(key, turnId, { status: "stopped", phase: null });
    } else {
      patchTurn(key, turnId, { status: "error", phase: null, answer: "", error: aiErrorMessage(err), errorInSettings: isFixedInAiSettings(err) });
    }
  } finally {
    if (running.get(key)?.turnId === turnId) running.delete(key);
  }
}

/** Stops the answer on its way in a chat; what had arrived stays. */
export function stopAssistant(chat: Pick<AssistantChatRef, "accountId" | "threadId">): void {
  const key = assistantChatKey(chat.accountId, chat.threadId);
  const current = running.get(key);
  if (!current) return;
  current.controller.abort();
  running.delete(key);
  useAssistantStore.getState().patchTurn(key, current.turnId, { status: "stopped", phase: null });
}

/**
 * Asks the last question of a chat again (after an answer, a stop or an
 * error): the old turn is replaced by the new one.
 */
export async function regenerateAssistant(chat: AssistantChatRef): Promise<void> {
  const key = assistantChatKey(chat.accountId, chat.threadId);
  if (running.has(key)) return;
  const turns = assistantTurns(useAssistantStore.getState(), key);
  const last = turns[turns.length - 1];
  if (!last || last.status === "working") return;
  useAssistantStore.getState().removeTurn(key, last.id);
  await askAssistant(chat, last.question, { intent: last.intent });
}

/** Stops everything and forgets what is running (tests). */
export function resetAssistantSessions(): void {
  for (const { controller } of running.values()) controller.abort();
  running.clear();
}
