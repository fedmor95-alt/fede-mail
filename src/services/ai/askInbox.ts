import { getMessagesByIds } from "@/services/db/messages";
import { ensureBodies } from "@/services/messageBodies";
import { askInbox as callAskInbox, type AiCallOptions } from "./aiService";
import { messageOwnText, type MailExcerpt } from "./context";
import { retrieveForQuestion, type RetrievedThread } from "./mailboxRetrieval";
import { requireUsableLine } from "./router";

/** A message the answer was written from: enough to show it and to open its conversation. */
export interface AskInboxSource {
  messageId: string;
  accountId: string;
  threadId: string;
  subject: string;
  /** "Name <address>", or whichever of the two is known. */
  from: string;
  date: number;
}

export interface AskInboxResult {
  answer: string;
  sourceMessages: AskInboxSource[];
  /** False when the answer is a fixed message from the app, not text written by a model. */
  aiGenerated: boolean;
}

/** How many conversations the model is given to answer from. */
const MAX_SOURCES = 15;

export const ASK_INBOX_NOT_UNDERSTOOD = "Non ho capito la domanda. Prova a scriverla in un altro modo.";
export const ASK_INBOX_NO_MAIL = "Non ho trovato email che parlano di questo. Prova con altre parole.";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function headerOf(thread: RetrievedThread): string {
  const d = new Date(thread.date);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `[Message ID: ${thread.messageId}]\nFrom: ${thread.from || "unknown"}\nDate: ${date}\nSubject: ${thread.subject || "(no subject)"}`;
}

/**
 * What each found message says: its own text (downloaded when it was never
 * opened), without the quoted history. A message whose text cannot be had
 * is represented by the excerpt the search already has.
 */
async function excerptsOf(threads: RetrievedThread[]): Promise<MailExcerpt[]> {
  const texts = new Map<string, string>();
  const byAccount = new Map<string, string[]>();
  for (const t of threads) byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t.messageId]);

  for (const [accountId, ids] of byAccount) {
    try {
      for (const message of await ensureBodies(await getMessagesByIds(accountId, ids))) {
        texts.set(`${message.account_id}\u0000${message.id}`, messageOwnText(message));
      }
    } catch {
      // the excerpts below still answer many questions
    }
  }

  return threads.map((t) => ({
    header: headerOf(t),
    text: texts.get(`${t.accountId}\u0000${t.messageId}`) || t.excerpt,
  }));
}

/**
 * Answers a question about the user's mail: the conversations it is about
 * are looked up on this computer (see `retrieveForQuestion`), and a model
 * writes the answer from the text of their best matching messages.
 */
export async function askMyInbox(
  question: string,
  accountId: string,
  options: AiCallOptions = {},
): Promise<AskInboxResult> {
  // Said now, and not after a search whose outcome would hide it.
  await requireUsableLine();
  const { threads, usedQuery } = await retrieveForQuestion(question, accountId, {
    signal: options.signal,
    limit: MAX_SOURCES,
    interpret: true,
  });

  if (threads.length === 0) {
    return {
      // Nothing to search for means the question had no usable word at all.
      answer: usedQuery ? ASK_INBOX_NO_MAIL : ASK_INBOX_NOT_UNDERSTOOD,
      sourceMessages: [],
      aiGenerated: false,
    };
  }

  const answer = await callAskInbox(question, accountId, await excerptsOf(threads), options);
  return {
    answer,
    sourceMessages: threads.map((t) => ({
      messageId: t.messageId,
      accountId: t.accountId,
      threadId: t.threadId,
      subject: t.subject,
      from: t.from,
      date: t.date,
    })),
    aiGenerated: true,
  };
}
