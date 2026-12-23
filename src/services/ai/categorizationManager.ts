import { isAiFeatureUsable } from "./features";
import { categorizeThreadBatch } from "./aiService";
import { AiError } from "./errors";
import { getAiResultsForThreads, saveAiResult, threadFingerprint } from "@/services/db/aiResults";
import {
  getRecentRuleCategorizedThreadIds,
  setThreadCategoriesBatch,
} from "@/services/db/threadCategories";

/** Marks, per thread, that the model was already asked for its category. */
const AI_CATEGORY_KIND = "auto_category";

export async function categorizeNewThreads(accountId: string): Promise<void> {
  try {
    // The switch is on and an account is enabled for automatic jobs.
    if (!(await isAiFeatureUsable("auto_categorize"))) return;

    // Recently rule-categorized inbox threads (AI refines, not replaces)...
    const recent = await getRecentRuleCategorizedThreadIds(accountId, 20);
    if (recent.length === 0) return;

    // ...that the model has not seen as they are now. This runs after every
    // sync that changed anything (reading a message is a change): without
    // this the same threads would be sent, and counted, over and over.
    const fingerprints = new Map(
      recent.map((t) => [t.id, threadFingerprint({ messageCount: t.messageCount, lastMessageAt: t.lastMessageAt })]),
    );
    const asked = await getAiResultsForThreads(
      accountId,
      recent.map((t) => t.id),
      AI_CATEGORY_KIND,
    );
    const threads = recent.filter((t) => asked.get(t.id)?.fingerprint !== fingerprints.get(t.id));
    if (threads.length === 0) return;

    const { categories, sentIds } = await categorizeThreadBatch(
      threads.map((t) => ({
        id: t.id,
        subject: t.subject ?? "",
        snippet: t.snippet ?? "",
        fromAddress: t.fromAddress ?? "",
      })),
    );

    // Store results (setThreadCategoriesBatch respects manual overrides)
    if (categories.size > 0) await setThreadCategoriesBatch(accountId, categories);

    // Every thread the model was shown counts as asked, also when its answer
    // had nothing usable for it: asking again would give the same.
    for (const threadId of sentIds) {
      await saveAiResult(accountId, threadId, AI_CATEGORY_KIND, categories.get(threadId) ?? "", {
        fingerprint: fingerprints.get(threadId),
      });
    }
  } catch (err) {
    // Non-blocking. Reaching the day's limit is expected, not an error.
    if (err instanceof AiError && err.code === "QUOTA_EXCEEDED") return;
    console.error("Auto-categorization failed:", err instanceof AiError ? err.code : err);
  }
}
