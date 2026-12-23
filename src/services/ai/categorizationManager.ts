import { isAiFeatureUsable } from "./features";
import { categorizeThreads } from "./aiService";
import { AiError } from "./errors";
import {
  getRecentRuleCategorizedThreadIds,
  setThreadCategoriesBatch,
} from "@/services/db/threadCategories";

export async function categorizeNewThreads(accountId: string): Promise<void> {
  try {
    // The switch is on and an account is enabled for automatic jobs.
    if (!(await isAiFeatureUsable("auto_categorize"))) return;

    // Get recently rule-categorized inbox threads (AI refines, not replaces)
    const threads = await getRecentRuleCategorizedThreadIds(accountId, 20);
    if (threads.length === 0) return;

    const categories = await categorizeThreads(
      threads.map((t) => ({
        id: t.id,
        subject: t.subject ?? "",
        snippet: t.snippet ?? "",
        fromAddress: t.fromAddress ?? "",
      })),
    );

    if (categories.size === 0) return;

    // Store results (setThreadCategoriesBatch respects manual overrides)
    await setThreadCategoriesBatch(accountId, categories);
  } catch (err) {
    // Non-blocking. Reaching the day's limit is expected, not an error.
    if (err instanceof AiError && err.code === "QUOTA_EXCEEDED") return;
    console.error("Auto-categorization failed:", err instanceof AiError ? err.code : err);
  }
}
