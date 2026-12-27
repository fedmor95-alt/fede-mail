import { getMessagesByIds, type DbMessage } from "@/services/db/messages";
import { searchMessages, searchThreadsByWords, type SearchResult } from "@/services/db/search";
import { splitFreeText } from "@/services/search/ftsQuery";
import { interpretQuery, loadQueryContext } from "@/services/search/naturalQuery";
import { parseSearchQuery } from "@/services/search/searchParser";
import { significantTerms } from "@/services/search/stopWords";
import { messageOwnText } from "./context";
import { AiError } from "./errors";

/**
 * Finds the mail a question is about, in what is stored on this computer.
 *
 * Two searches are put together: the question turned into operators by a
 * model (who, when, which label: optional), and a plain search for the
 * question's own words, where one word is enough. Both give one message
 * per conversation. The conversations with more of the words come first,
 * and among those that match equally well, the newest. Nothing is
 * downloaded and no model reads the mail here: the excerpts come from the
 * text already stored.
 */

export interface RetrievedThread {
  accountId: string;
  threadId: string;
  /** The message of the thread that matched best: the excerpt is taken from it. */
  messageId: string;
  subject: string;
  /** "Name <address>", or whichever of the two is known. */
  from: string;
  /** When that message was sent, in milliseconds. */
  date: number;
  excerpt: string;
}

export interface MailboxRetrieval {
  /** One entry per conversation, the most relevant first. */
  threads: RetrievedThread[];
  /** The operator query when the question was interpreted, otherwise the words searched; empty when there was nothing to search for. */
  usedQuery: string;
}

export interface RetrievalOptions {
  signal?: AbortSignal;
  /** How many conversations at most (12 when not given, never more than 50). */
  limit?: number;
  /** Also ask a model to turn the question into operators (needs the `nl_search` feature; skipped silently when it cannot be used). */
  interpret?: boolean;
}

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;
/** Conversations taken from each search before the two are put together. */
const CANDIDATE_THREADS = 80;
export const EXCERPT_CHARS = 600;

/**
 * What to look for to find a word in its other forms too: Italian (and
 * much of English) changes the last vowel ("fattura", "fatture"), and the
 * index finds a string wherever it appears inside a word. Only longer
 * words lose the vowel: a short one without it would match far too much.
 * The stem is searched next to the word, never in its place: it also finds
 * other words ("Franc" is in "Francesca"), which must rank below the word.
 */
export function searchStem(word: string): string {
  return [...word].length >= 6 && /[aeio]$/i.test(word) ? word.slice(0, -1) : word;
}

function stopIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AiError("ABORTED");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A passage of at most `maxChars` from the text, starting a little before
 * the first of the terms found in it (from its beginning when none is).
 * It is cut between words and "…" marks what was left out.
 */
export function excerptAround(text: string, terms: string[], maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;

  let hit = -1;
  for (const term of terms) {
    if (!term) continue;
    const at = new RegExp(escapeRegExp(term), "i").exec(clean)?.index ?? -1;
    if (at !== -1 && (hit === -1 || at < hit)) hit = at;
  }

  // Room for the marks on both sides.
  const room = Math.max(1, maxChars - 4);
  let start = 0;
  if (hit > room * 0.4) {
    const space = clean.indexOf(" ", hit - Math.floor(room * 0.25));
    start = space !== -1 && space < hit ? space + 1 : hit;
  }

  let end = Math.min(clean.length, start + room);
  if (end < clean.length) {
    const space = clean.lastIndexOf(" ", end);
    if (space > start + room * 0.5) end = space;
    else {
      // No space near: at least not in the middle of a character.
      const code = clean.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
  }

  return `${start > 0 ? "… " : ""}${clean.slice(start, end).trim()}${end < clean.length ? " …" : ""}`;
}

function threadKey(hit: Pick<SearchResult, "account_id" | "thread_id">): string {
  return `${hit.account_id}\u0000${hit.thread_id}`;
}

/** The searches give one message per conversation; a second one, should it come, is ignored. */
function bestPerThread(hits: SearchResult[]): Map<string, SearchResult> {
  const best = new Map<string, SearchResult>();
  for (const hit of hits) {
    const key = threadKey(hit);
    if (!best.has(key)) best.set(key, hit);
  }
  return best;
}

/**
 * One message per conversation, most relevant first: conversations found
 * by both searches (in the order of the word search: most words, then
 * newest), then those only the operators found (newest first), then those
 * only the words found.
 */
function mergeHits(fromOperators: SearchResult[], fromKeywords: SearchResult[]): SearchResult[] {
  const operators = bestPerThread(fromOperators);
  const keywords = bestPerThread(fromKeywords);
  const both: SearchResult[] = [];
  const keywordsOnly: SearchResult[] = [];
  // A conversation found by both is shown by the message that has the words.
  for (const [key, hit] of keywords) (operators.has(key) ? both : keywordsOnly).push(hit);
  const operatorsOnly = [...operators].filter(([key]) => !keywords.has(key)).map(([, hit]) => hit);
  return [...both, ...operatorsOnly, ...keywordsOnly];
}

function senderOf(hit: SearchResult): string {
  if (hit.from_name && hit.from_address) return `${hit.from_name} <${hit.from_address}>`;
  return hit.from_name ?? hit.from_address ?? "";
}

/** The stored text of the given messages. What cannot be read is simply missing. */
async function storedTexts(hits: SearchResult[]): Promise<Map<string, string>> {
  const idsByAccount = new Map<string, string[]>();
  for (const hit of hits) idsByAccount.set(hit.account_id, [...(idsByAccount.get(hit.account_id) ?? []), hit.message_id]);

  const texts = new Map<string, string>();
  for (const [accountId, ids] of idsByAccount) {
    let messages: DbMessage[];
    try {
      messages = await getMessagesByIds(accountId, ids);
    } catch {
      // the previews still say something
      continue;
    }
    for (const message of messages) texts.set(`${message.account_id}\u0000${message.id}`, messageOwnText(message));
  }
  return texts;
}

/**
 * The conversations that can answer a question, from the given mail account
 * (`null`: every account). Throws when the local search itself fails, and
 * an AiError "ABORTED" when stopped; a failed interpretation only means
 * the words alone are searched.
 */
export async function retrieveForQuestion(
  question: string,
  accountId: string | null,
  opts: RetrievalOptions = {},
): Promise<MailboxRetrieval> {
  const requested = opts.limit ?? DEFAULT_LIMIT;
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_LIMIT));
  const scope = accountId ?? undefined;
  const keywords = significantTerms(question);
  const stems = keywords.map(searchStem);
  stopIfAborted(opts.signal);

  const interpreting = opts.interpret
    ? loadQueryContext(accountId ? [accountId] : null).then((ctx) => interpretQuery(question, ctx, { signal: opts.signal }))
    : Promise.resolve(null);
  const byOperators = interpreting.then(async (interpretation) => {
    if (!interpretation || opts.signal?.aborted) return { interpretation, hits: [] as SearchResult[] };
    try {
      const hits = await searchMessages(interpretation.query, scope, CANDIDATE_THREADS, { perThread: true });
      return { interpretation, hits };
    } catch (err) {
      console.warn("[retrieval] the interpreted search failed:", err);
      return { interpretation: null, hits: [] as SearchResult[] };
    }
  });
  const byKeywords: Promise<SearchResult[]> =
    keywords.length > 0
      ? searchThreadsByWords(
          keywords.map((word, index) => ({ word, stem: stems[index] })),
          scope,
          CANDIDATE_THREADS,
        )
      : Promise.resolve([]);

  const [{ interpretation, hits: fromOperators }, fromKeywords] = await Promise.all([byOperators, byKeywords]);
  stopIfAborted(opts.signal);

  const usedQuery = interpretation?.query ?? keywords.join(" ");
  const chosen = mergeHits(fromOperators, fromKeywords).slice(0, limit);
  if (chosen.length === 0) return { threads: [], usedQuery };

  // The excerpt shows where the words are: the question's and the query's.
  const queryWords = interpretation ? splitFreeText(parseSearchQuery(interpretation.query).freeText).terms : [];
  const words = [...keywords, ...stems, ...queryWords];
  const texts = await storedTexts(chosen);
  stopIfAborted(opts.signal);

  return {
    usedQuery,
    threads: chosen.map((hit) => ({
      accountId: hit.account_id,
      threadId: hit.thread_id,
      messageId: hit.message_id,
      subject: hit.subject ?? "",
      from: senderOf(hit),
      date: hit.date,
      excerpt: excerptAround(
        texts.get(`${hit.account_id}\u0000${hit.message_id}`) || (hit.snippet ?? ""),
        words,
        EXCERPT_CHARS,
      ),
    })),
  };
}
