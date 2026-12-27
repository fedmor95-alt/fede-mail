import { isAiFeatureUsable } from "./features";
import { categorizeThreadBatch } from "./aiService";
import { AiError, failedOnContent } from "./errors";
import { getAiResultsForThreads, saveAiResult, threadFingerprint } from "@/services/db/aiResults";
import {
  AI_CATEGORY_KIND,
  getRecentRuleCategorizedThreadIds,
  setThreadCategoriesBatch,
} from "@/services/db/threadCategories";

/** Requests one run may take to work around mail the model turns down. */
const MAX_CALLS_PER_RUN = 8;

/** The run in progress for each mail account, and whether it was asked for again meanwhile. */
const runs = new Map<string, { again: boolean; done: Promise<void> }>();

/**
 * Has the model refine the categories the rules gave to recent mail. One run
 * at a time per mail account: a run asked for while one is in progress would
 * send the same mail again, so it starts when that one ends.
 */
export function categorizeNewThreads(accountId: string): Promise<void> {
  const current = runs.get(accountId);
  if (current) {
    current.again = true;
    return current.done;
  }
  const run = { again: false, done: Promise.resolve() };
  runs.set(accountId, run);
  run.done = (async () => {
    try {
      do {
        run.again = false;
        await categorizeOnce(accountId);
      } while (run.again);
    } finally {
      runs.delete(accountId);
    }
  })();
  return run.done;
}

async function categorizeOnce(accountId: string): Promise<void> {
  try {
    // The switch is on and an account is enabled for automatic jobs.
    if (!(await isAiFeatureUsable("auto_categorize"))) return;

    // Recently rule-categorized inbox threads (AI refines, not replaces)...
    const recent = await getRecentRuleCategorizedThreadIds(accountId, 20);
    if (recent.length === 0) return;

    // ...that the model has not seen as they are now. This runs after every
    // sync that changed anything (reading a message is a change, and so is
    // every save of a draft): without this the same threads would be sent,
    // and counted, over and over. "As they are now" means the mail they
    // received: what the user writes in a thread does not change its category.
    const fingerprints = new Map(
      recent.map((t) => [
        t.id,
        t.receivedFingerprint ?? threadFingerprint({ messageCount: t.messageCount, lastMessageAt: t.lastMessageAt }),
      ]),
    );
    const asked = await getAiResultsForThreads(
      accountId,
      recent.map((t) => t.id),
      AI_CATEGORY_KIND,
    );
    const threads = recent.filter((t) => asked.get(t.id)?.fingerprint !== fingerprints.get(t.id));
    if (threads.length === 0) return;

    // Every thread the model was shown counts as asked, also when its answer
    // had nothing usable for it: asking again would give the same.
    const markAsked = async (threadIds: string[], categories = new Map<string, string>()) => {
      for (const threadId of threadIds) {
        await saveAiResult(accountId, threadId, AI_CATEGORY_KIND, categories.get(threadId) ?? "", {
          fingerprint: fingerprints.get(threadId),
        });
      }
    };

    // One mail a model turns down must not keep the others from their
    // category, nor be sent again after every sync: a batch that fails for
    // what it contains is asked again in halves, down to that mail.
    const batches = [
      threads.map((t) => ({
        id: t.id,
        subject: t.subject ?? "",
        snippet: t.snippet ?? "",
        fromAddress: t.fromAddress ?? "",
      })),
    ];
    let calls = 0;
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      if (calls >= MAX_CALLS_PER_RUN) {
        await markAsked(batch.map((t) => t.id));
        continue;
      }
      calls++;
      try {
        const { categories, sentIds } = await categorizeThreadBatch(batch);
        // Store results (setThreadCategoriesBatch respects manual overrides)
        if (categories.size > 0) await setThreadCategoriesBatch(accountId, categories);
        await markAsked(sentIds, categories);
      } catch (err) {
        if (!failedOnContent(err)) throw err;
        if (batch.length === 1) {
          await markAsked(batch.map((t) => t.id));
        } else {
          const half = Math.ceil(batch.length / 2);
          batches.push(batch.slice(0, half), batch.slice(half));
        }
      }
    }
  } catch (err) {
    // Non-blocking. Reaching the day's limit is expected, not an error.
    if (err instanceof AiError && err.code === "DAILY_LIMIT") return;
    console.error("Auto-categorization failed:", err instanceof AiError ? err.code : err);
  }
}
