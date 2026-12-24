import {
  detectLanguage,
  detectMessageLanguage,
  MIN_OFFER_CONFIDENCE,
  translationAdvice,
} from "@/services/ai/languageDetect";
import type { DbMessage } from "@/services/db/messages";

/**
 * Whether to offer "Traduci la risposta in …": the user is answering a
 * conversation whose last received message is in one language and has
 * written the reply in another. Everything is worked out on this computer.
 */

/** The last message of the conversation that the user did not send. */
export function lastIncomingMessage(messages: DbMessage[], ownAddresses: string[]): DbMessage | null {
  const own = new Set(ownAddresses.map((address) => address.trim().toLowerCase()).filter(Boolean));
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message && !own.has((message.from_address ?? "").trim().toLowerCase())) return message;
  }
  return null;
}

export interface TranslateOfferInput {
  /** Only a reply is offered a translation: a new message has nobody's language to match. */
  mode: "new" | "reply" | "replyAll" | "forward";
  messages: DbMessage[];
  /** The user's own addresses: what they sent is not what they received. */
  ownAddresses: string[];
  /** What the user wrote, without the quoted message and the signature. */
  ownText: string;
}

/**
 * The language (ISO 639-1) to offer to translate the reply into, or null.
 * Null whenever either language cannot be told with confidence: a wrong
 * offer is worse than none.
 */
export function findTranslateOffer(input: TranslateOfferInput): string | null {
  if (input.mode !== "reply" && input.mode !== "replyAll") return null;
  const incoming = lastIncomingMessage(input.messages, input.ownAddresses);
  if (!incoming) return null;

  const theirs = detectMessageLanguage({
    subject: incoming.subject,
    bodyHtml: incoming.body_html,
    bodyText: incoming.body_text,
  });
  if (!theirs || theirs.confidence < MIN_OFFER_CONFIDENCE) return null;

  // Too short to tell (a few words) gives null, and nothing is offered.
  const mine = detectLanguage(input.ownText);
  if (!mine) return null;
  return translationAdvice(mine, theirs.lang).offer ? theirs.lang : null;
}
