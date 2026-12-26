import { deleteAiResult, getAiResult, saveAiResult, threadFingerprint } from "@/services/db/aiResults";
import {
  getWritingStyleProfile,
  upsertWritingStyleProfile,
  deleteWritingStyleProfile,
} from "@/services/db/writingStyleProfiles";
import { getRecentSentMessages, type DbMessage } from "@/services/db/messages";
import { getAccount } from "@/services/db/accounts";
import { asEmailHtml, type AiCallOptions } from "./aiService";
import { buildThreadContext, fitLines, fitText, messageOwnText, roomFor, wrapEmailContent } from "./context";
import { isAiFeatureEnabled, isAiFeatureUsable } from "./features";
import { requireAiFeature } from "./requireFeature";
import { runAi } from "./router";
import { WRITING_STYLE_ANALYSIS_PROMPT, AUTO_DRAFT_REPLY_PROMPT } from "./prompts";

const SAMPLE_CHARS = 1000;

/**
 * Analyze writing style from sent email samples. An automatic job: it runs
 * on the background line.
 */
export async function analyzeWritingStyle(samples: DbMessage[]): Promise<string> {
  const texts = samples
    .map((msg) => fitText(messageOwnText(msg), SAMPLE_CHARS))
    .filter((text) => text.length > 0)
    .map((text) => `--- Sample ---\n${text}`);

  const { text } = await runAi(
    { feature: "writing_style", tier: "background" },
    {
      system: WRITING_STYLE_ANALYSIS_PROMPT,
      messages: (budget) => {
        // Whole samples only: half a sample says little about how someone writes.
        const kept = fitLines(texts, roomFor(budget, WRITING_STYLE_ANALYSIS_PROMPT) - 40);
        return [{ role: "user", content: wrapEmailContent(kept.join("\n")) }];
      },
      maxTokens: 500,
    },
  );
  return text.trim();
}

/**
 * Get existing style profile or create one by analyzing recent sent emails.
 */
export async function getOrCreateStyleProfile(accountId: string): Promise<string | null> {
  // Check for cached profile
  const existing = await getWritingStyleProfile(accountId);
  if (existing) return (await isAiFeatureEnabled("writing_style")) ? existing.profile_text : null;

  // The switch is on and an account is enabled for automatic jobs.
  if (!(await isAiFeatureUsable("writing_style"))) return null;

  // Get account email for matching sent messages
  const account = await getAccount(accountId);
  if (!account) return null;

  // Fetch recent sent messages
  const sentMessages = await getRecentSentMessages(accountId, account.email, 15);
  if (sentMessages.length < 3) return null; // Not enough samples

  // Analyze and cache
  const profileText = await analyzeWritingStyle(sentMessages);
  await upsertWritingStyleProfile(accountId, profileText, sentMessages.length);
  return profileText;
}

/**
 * Force re-analysis of writing style from latest sent emails.
 */
export async function refreshWritingStyle(accountId: string): Promise<string | null> {
  await deleteWritingStyleProfile(accountId);
  return getOrCreateStyleProfile(accountId);
}

export type AutoDraftMode = "reply" | "replyAll";

const AUTO_DRAFT_KIND = "auto_draft";

/**
 * Generate an auto-draft reply for a thread. The saved draft is reused until
 * a new message arrives in the thread. An automatic job: it runs on the
 * background line.
 */
export async function generateAutoDraft(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  mode: AutoDraftMode,
  options: Pick<AiCallOptions, "signal"> = {},
): Promise<string> {
  const fingerprint = threadFingerprint(messages);
  const cached = await getAiResult(accountId, threadId, AUTO_DRAFT_KIND, mode, fingerprint);
  // Cleaned again: a draft saved by an earlier version may still hold links.
  if (cached) return asEmailHtml(cached.content);
  await requireAiFeature("auto_draft");

  // The draft is still worth having when the style cannot be worked out.
  const styleProfile = await getOrCreateStyleProfile(accountId).catch(() => null);
  const styleSection = styleProfile ? `\n\nUser's writing style:\n${styleProfile}` : "";

  const { text, servedBy } = await runAi(
    { feature: "auto_draft", tier: "background" },
    {
      system: AUTO_DRAFT_REPLY_PROMPT,
      messages: (budget) => [
        {
          role: "user",
          content:
            buildThreadContext(messages, {
              maxChars: roomFor(budget, AUTO_DRAFT_REPLY_PROMPT, styleSection),
              newestFirstPriority: true,
            }) + styleSection,
        },
      ],
      maxTokens: 1500,
      signal: options.signal,
    },
  );

  const draft = asEmailHtml(text);
  await saveAiResult(accountId, threadId, AUTO_DRAFT_KIND, draft, { key: mode, fingerprint, model: servedBy.model });
  return draft;
}

/**
 * Regenerate auto-draft (forget the saved one and generate fresh).
 */
export async function regenerateAutoDraft(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  mode: AutoDraftMode,
  options: Pick<AiCallOptions, "signal"> = {},
): Promise<string> {
  // Before the saved draft is thrown away: with the switch off no new one would come.
  await requireAiFeature("auto_draft");
  await deleteAiResult(accountId, threadId, AUTO_DRAFT_KIND, mode);
  return generateAutoDraft(threadId, accountId, messages, mode, options);
}

/**
 * Whether drafts are prepared automatically: the switch is on and an account
 * is enabled for automatic jobs. Asks nothing of any model.
 */
export async function isAutoDraftEnabled(): Promise<boolean> {
  return isAiFeatureUsable("auto_draft");
}
