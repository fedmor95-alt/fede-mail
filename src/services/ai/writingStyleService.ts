import { getAiResult, saveAiResult, threadFingerprint } from "@/services/db/aiResults";
import {
  getWritingStyleProfile,
  upsertWritingStyleProfile,
} from "@/services/db/writingStyleProfiles";
import { getRecentSentMessages, type DbMessage } from "@/services/db/messages";
import { getAccount } from "@/services/db/accounts";
import { asEmailHtml, type AiCallOptions } from "./aiService";
import { buildThreadContext, fitLines, fitText, messageOwnText, roomFor, wrapEmailContent } from "./context";
import { AiError } from "./errors";
import { isAiFeatureEnabled, isAiFeatureUsable } from "./features";
import { requireAiFeature } from "./requireFeature";
import { runAi, type AiTask } from "./router";
import { withoutOpenDraft } from "./threadMessages";
import { WRITING_STYLE_ANALYSIS_PROMPT, AUTO_DRAFT_REPLY_PROMPT } from "./prompts";

const SAMPLE_CHARS = 1000;

/**
 * Analyze writing style from sent email samples. An automatic job: it runs
 * on the background line. `userWaiting` says that a draft is waiting for it.
 */
export async function analyzeWritingStyle(
  samples: DbMessage[],
  options: Pick<AiTask, "userWaiting"> = {},
): Promise<string> {
  const texts = samples
    .map((msg) => fitText(messageOwnText(msg), SAMPLE_CHARS))
    .filter((text) => text.length > 0)
    .map((text) => `--- Sample ---\n${text}`);

  const { text } = await runAi(
    { feature: "writing_style", tier: "background", ...options },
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

/** The saved style, while its switch is on. Asks no model. */
async function getSavedStyleProfile(accountId: string): Promise<string | null> {
  const existing = await getWritingStyleProfile(accountId);
  return existing && (await isAiFeatureEnabled("writing_style")) ? existing.profile_text : null;
}

/**
 * Get existing style profile or create one by analyzing recent sent emails.
 */
export async function getOrCreateStyleProfile(
  accountId: string,
  options: Pick<AiTask, "userWaiting"> = {},
): Promise<string | null> {
  // Check for cached profile
  const existing = await getWritingStyleProfile(accountId);
  if (existing) return (await isAiFeatureEnabled("writing_style")) ? existing.profile_text : null;
  return createStyleProfile(accountId, options);
}

/** Reads the latest sent mail and saves the style in place of the one before; null (and nothing saved) when it cannot. */
async function createStyleProfile(
  accountId: string,
  options: Pick<AiTask, "userWaiting"> = {},
): Promise<string | null> {

  // The switch is on and an account is enabled for automatic jobs.
  if (!(await isAiFeatureUsable("writing_style"))) return null;

  // Get account email for matching sent messages
  const account = await getAccount(accountId);
  if (!account) return null;

  // Fetch recent sent messages
  const sentMessages = await getRecentSentMessages(accountId, account.email, 15);
  if (sentMessages.length < 3) return null; // Not enough samples

  // Analyze and cache
  const profileText = await analyzeWritingStyle(sentMessages, options);
  await upsertWritingStyleProfile(accountId, profileText, sentMessages.length);
  return profileText;
}

/**
 * Force re-analysis of writing style from latest sent emails. The style known
 * so far stays until the new one is ready. Null when there is too little sent
 * mail to learn from.
 */
export async function refreshWritingStyle(accountId: string): Promise<string | null> {
  return createStyleProfile(accountId);
}

export type AutoDraftMode = "reply" | "replyAll";

const AUTO_DRAFT_KIND = "auto_draft";

/**
 * Generate an auto-draft reply for a thread. The saved draft is reused until
 * a new message arrives in the thread. An automatic job: it runs on the
 * background line, but ahead of the ones nobody is waiting for.
 */
export async function generateAutoDraft(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  mode: AutoDraftMode,
  options: Pick<AiCallOptions, "signal"> = {},
): Promise<string> {
  const thread = await withoutOpenDraft(accountId, threadId, messages);
  const fingerprint = threadFingerprint(thread);
  const cached = await getAiResult(accountId, threadId, AUTO_DRAFT_KIND, mode, fingerprint);
  // Cleaned again: a draft saved by an earlier version may still hold links.
  if (cached) return asEmailHtml(cached.content);
  await requireAiFeature("auto_draft");

  // The draft is still worth having when the style cannot be worked out.
  const styleProfile = await getOrCreateStyleProfile(accountId, { userWaiting: true }).catch(() => null);
  if (options.signal?.aborted) throw new AiError("ABORTED");
  return writeAutoDraft({ feature: "auto_draft", tier: "background", userWaiting: true }, styleProfile, {
    threadId,
    accountId,
    thread,
    fingerprint,
    mode,
    signal: options.signal,
  });
}

interface AutoDraftJob {
  threadId: string;
  accountId: string;
  thread: DbMessage[];
  fingerprint: string;
  mode: AutoDraftMode;
  signal?: AbortSignal;
}

/** Asks for the draft and saves it in place of the one before. */
async function writeAutoDraft(task: AiTask, styleProfile: string | null, job: AutoDraftJob): Promise<string> {
  const { threadId, accountId, thread, fingerprint, mode, signal } = job;
  const styleSection = styleProfile ? `\n\nUser's writing style:\n${styleProfile}` : "";

  const { text, servedBy } = await runAi(
    task,
    {
      system: AUTO_DRAFT_REPLY_PROMPT,
      messages: (budget) => [
        {
          role: "user",
          content:
            buildThreadContext(thread, {
              maxChars: roomFor(budget, AUTO_DRAFT_REPLY_PROMPT, styleSection),
              newestFirstPriority: true,
            }) + styleSection,
        },
      ],
      maxTokens: 1500,
      signal,
    },
  );

  const draft = asEmailHtml(text);
  await saveAiResult(accountId, threadId, AUTO_DRAFT_KIND, draft, { key: mode, fingerprint, model: servedBy.model });
  return draft;
}

/**
 * Writes the draft afresh, in place of the saved one, which stays when this
 * fails. The user pressed a button for it: it goes to the models they talk
 * to, outside the limit and the queue of the automatic jobs, and uses the
 * style only when it is already known.
 */
export async function regenerateAutoDraft(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  mode: AutoDraftMode,
  options: Pick<AiCallOptions, "signal"> = {},
): Promise<string> {
  await requireAiFeature("auto_draft");
  const thread = await withoutOpenDraft(accountId, threadId, messages);
  const styleProfile = await getSavedStyleProfile(accountId).catch(() => null);
  return writeAutoDraft({ feature: "auto_draft", tier: "interactive" }, styleProfile, {
    threadId,
    accountId,
    thread,
    fingerprint: threadFingerprint(thread),
    mode,
    signal: options.signal,
  });
}

/**
 * Whether drafts are prepared automatically: the switch is on and an account
 * is enabled for automatic jobs. Asks nothing of any model.
 */
export async function isAutoDraftEnabled(): Promise<boolean> {
  return isAiFeatureUsable("auto_draft");
}
