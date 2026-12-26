import type { DbMessage } from "@/services/db/messages";
import { getThreadLabelIds } from "@/services/db/threads";
import { getOwnAddresses } from "@/services/db/triage";

/**
 * Which messages of a thread a result depends on. The user's own draft is
 * saved again every few seconds while they write, each time as another
 * message: counted in, it would make every saved result look out of date.
 */

async function ownAddressesOf(accountId: string): Promise<Set<string>> {
  try {
    return (await getOwnAddresses()).get(accountId) ?? new Set();
  } catch {
    return new Set();
  }
}

function isOwn(message: DbMessage, own: Set<string>): boolean {
  const from = message.from_address?.trim().toLowerCase();
  return !!from && own.has(from);
}

/** The messages others wrote; all of them when there is none. */
export async function receivedMessages(accountId: string, messages: DbMessage[]): Promise<DbMessage[]> {
  const own = await ownAddressesOf(accountId);
  const received = messages.filter((m) => !isOwn(m, own));
  return received.length > 0 ? received : messages;
}

/**
 * The thread without the draft being written in it. Which message is the
 * draft is not recorded, only that the thread has one: what the user wrote
 * after the last message received is left out while it does.
 */
export async function withoutOpenDraft(
  accountId: string,
  threadId: string,
  messages: DbMessage[],
): Promise<DbMessage[]> {
  try {
    if (!(await getThreadLabelIds(accountId, threadId)).includes("DRAFT")) return messages;
  } catch {
    return messages;
  }
  const own = await ownAddressesOf(accountId);
  let end = messages.length;
  while (end > 0 && isOwn(messages[end - 1] as DbMessage, own)) end--;
  return end > 0 ? messages.slice(0, end) : messages;
}
