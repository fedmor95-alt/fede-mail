import { getUncategorizedInboxThreadIds, setThreadCategory } from "@/services/db/threadCategories";
import { getThreadLabelIds } from "@/services/db/threads";
import { categorizeByRules } from "./ruleEngine";

/**
 * Backfill uncategorized inbox threads with rule-based categorization.
 *
 * 1. Query inbox threads that have no entry in thread_categories
 * 2. For each, get labels and run the rule engine on the latest message's
 *    sender and unsubscribe header (the query already has them: no message
 *    is loaded, so a large inbox costs no body reads)
 * 3. Insert the resulting category
 * 4. Return count of categorized threads
 */
export async function backfillUncategorizedThreads(
  accountId: string,
  batchSize = 50,
): Promise<number> {
  let totalCategorized = 0;
  let batch: Awaited<ReturnType<typeof getUncategorizedInboxThreadIds>>;

  do {
    batch = await getUncategorizedInboxThreadIds(accountId, batchSize);

    await Promise.all(batch.map(async (thread) => {
      const labelIds = await getThreadLabelIds(accountId, thread.id);

      const category = categorizeByRules({
        labelIds,
        fromAddress: thread.fromAddress ?? null,
        listUnsubscribe: thread.listUnsubscribe ?? null,
      });

      await setThreadCategory(accountId, thread.id, category, false);
      totalCategorized++;
    }));
  } while (batch.length === batchSize);

  return totalCategorized;
}
