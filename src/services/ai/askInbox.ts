import { searchMessages, type SearchResult } from "@/services/db/search";
import { getMessagesByIds } from "@/services/db/messages";
import { ensureBodies } from "@/services/messageBodies";
import { askInbox as callAskInbox, type AiCallOptions } from "./aiService";
import { messageOwnText, type MailExcerpt } from "./context";

const STOP_WORDS = new Set([
  // English
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "shall", "can", "need", "dare", "ought",
  "used", "to", "of", "in", "for", "on", "with", "at", "by", "from",
  "as", "into", "through", "during", "before", "after", "above", "below",
  "between", "out", "off", "over", "under", "again", "further", "then",
  "once", "here", "there", "when", "where", "why", "how", "what", "which",
  "who", "whom", "this", "that", "these", "those", "am", "about", "up",
  "my", "me", "i", "we", "our", "you", "your", "he", "she", "it", "they",
  "them", "his", "her", "its", "and", "but", "or", "nor", "not", "so",
  "very", "just", "also", "any", "each", "every", "all", "both", "few",
  "more", "most", "some", "such", "no", "only", "own", "same", "than",
  "too", "if", "tell", "know", "find", "get", "got",
  // Italian
  "il", "lo", "la", "le", "gli", "un", "uno", "una", "di", "da", "con",
  "su", "per", "tra", "fra", "del", "dello", "della", "dei", "degli", "delle",
  "al", "allo", "alla", "ai", "agli", "alle", "dal", "dallo", "dalla", "dai",
  "dagli", "dalle", "nel", "nello", "nella", "nei", "negli", "nelle", "sul",
  "sullo", "sulla", "sui", "sugli", "sulle", "ed", "ma", "se", "che", "chi",
  "cui", "non", "come", "dove", "quando", "quanto", "quanta", "quanti",
  "quante", "quale", "quali", "cosa", "perché", "perche", "mi", "ti", "ci",
  "vi", "si", "io", "tu", "lui", "lei", "noi", "voi", "loro", "mio", "mia",
  "miei", "mie", "tuo", "tua", "suo", "sua", "nostro", "nostra", "è", "sono",
  "sei", "siamo", "siete", "era", "erano", "ho", "hai", "ha", "abbiamo",
  "avete", "hanno", "questo", "questa", "questi", "queste", "quello",
  "quella", "quelli", "quelle", "più", "piu", "anche", "già", "gia", "poi",
  "qui", "qua", "lì", "là", "dimmi", "trova", "trovami", "cerca", "so",
  "sai", "detto", "scritto", "mandato", "inviato", "arriva", "arrivata",
  "arrivato", "ricevuto", "ricevuta", "mail", "email", "posta", "messaggio",
]);

/**
 * Extract key search terms from a natural language question.
 * Uses a simple heuristic: remove common stop words and question words.
 */
function extractSearchTerms(question: string): string {
  return question
    .replace(/[?!.,;:'"«»“”]/g, " ")
    .split(/\s+/)
    .filter((word) => !STOP_WORDS.has(word.toLowerCase()) && word.length > 1)
    .join(" ");
}

export interface AskInboxResult {
  answer: string;
  sourceMessages: SearchResult[];
  /** False when the answer is a fixed message from the app, not text written by a model. */
  aiGenerated: boolean;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function headerOf(r: SearchResult): string {
  const d = new Date(r.date);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const from = r.from_name ? `${r.from_name} <${r.from_address}>` : (r.from_address ?? "unknown");
  return `[Message ID: ${r.message_id}]\nFrom: ${from}\nDate: ${date}\nSubject: ${r.subject ?? "(no subject)"}`;
}

/**
 * What each found message says: its own text (downloaded when it was never
 * opened), without the quoted history. A message whose text cannot be had
 * is represented by its preview.
 */
async function excerptsOf(results: SearchResult[]): Promise<MailExcerpt[]> {
  const texts = new Map<string, string>();
  const byAccount = new Map<string, string[]>();
  for (const r of results) byAccount.set(r.account_id, [...(byAccount.get(r.account_id) ?? []), r.message_id]);

  for (const [accountId, ids] of byAccount) {
    try {
      for (const message of await ensureBodies(await getMessagesByIds(accountId, ids))) {
        texts.set(`${message.account_id}\u0000${message.id}`, messageOwnText(message));
      }
    } catch {
      // the previews below still answer many questions
    }
  }

  return results.map((r) => ({
    header: headerOf(r),
    text: texts.get(`${r.account_id}\u0000${r.message_id}`) || (r.snippet ?? ""),
  }));
}

/**
 * Answer a natural language question by searching the user's inbox
 * and using AI to synthesize an answer from the results.
 */
export async function askMyInbox(
  question: string,
  accountId: string,
  options: AiCallOptions = {},
): Promise<AskInboxResult> {
  const terms = extractSearchTerms(question);
  if (!terms.trim()) {
    return {
      answer: "Non ho capito la domanda. Prova a scriverla in un altro modo.",
      sourceMessages: [],
      aiGenerated: false,
    };
  }

  const results = await searchMessages(terms, accountId, 15);
  if (results.length === 0) {
    return {
      answer: "Non ho trovato email che parlano di questo. Prova con altre parole.",
      sourceMessages: [],
      aiGenerated: false,
    };
  }

  const answer = await callAskInbox(question, accountId, await excerptsOf(results), options);
  return { answer, sourceMessages: results, aiGenerated: true };
}
