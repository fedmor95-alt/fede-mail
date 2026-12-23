import { isAiAvailable } from "./router";
import { categorizeThreads } from "./aiService";
import { AiError } from "./errors";
import { getSetting } from "@/services/db/settings";
import {
  getRecentRuleCategorizedThreadIds,
  setThreadCategoriesBatch,
} from "@/services/db/threadCategories";

export async function categorizeNewThreads(accountId: string): Promise<void> {
  try {
    const autoCat = await getSetting("ai_auto_categorize");
    if (autoCat === "false") return;

    // An automatic job: it needs an account in the background line.
    if (!(await isAiAvailable("background"))) return;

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
