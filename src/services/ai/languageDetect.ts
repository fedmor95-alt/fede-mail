import { francAll } from "franc-min";
import { htmlToPlainText, isForwardSubject, stripQuotedReply } from "./context";

/**
 * Which language a text is written in, worked out on this computer from the
 * letter patterns of the text (franc-min, MIT): nothing is sent anywhere.
 */

/** The languages looked for, and the two-letter code each is reported with. */
const ISO_639_1: Record<string, string> = {
  // Latin script
  ita: "it", eng: "en", fra: "fr", deu: "de", spa: "es", por: "pt", nld: "nl", pol: "pl", ron: "ro",
  swe: "sv", tur: "tr", ces: "cs", hun: "hu", hrv: "hr", ind: "id", vie: "vi",
  // Cyrillic
  rus: "ru", ukr: "uk", bul: "bg",
  // Arabic script
  arb: "ar", pes: "fa", urd: "ur",
  // Scripts used by one language
  hin: "hi", cmn: "zh", jpn: "ja", kor: "ko", ell: "el", tha: "th", ben: "bn", tam: "ta", tel: "te",
};
const CANDIDATES = Object.keys(ISO_639_1);

/** Latin-script text shorter than this (in letters) is not judged. */
export const MIN_DETECT_LETTERS = 60;
/** Scripts that narrow the choice to a few languages need less text. */
const MIN_DETECT_LETTERS_OTHER_SCRIPTS = 24;
/** Below this distance between the best and the second-best language the text is called ambiguous. */
const MIN_CONFIDENCE = 0.02;
/** The detector reads about this much; the start of a message is where its own text is. */
const SAMPLE_CHARS = 2000;

export interface DetectedLanguage {
  /** ISO 639-1 code. */
  lang: string;
  /**
   * From 0 to 1: how far the second-best language is from the best one
   * (1 when the script itself leaves no other candidate).
   */
  confidence: number;
}

const SIGNATURE_STARTS = [
  // The conventional delimiter: two dashes (and a space) alone on a line.
  /^--[ \t]?$/m,
  /^(?:Sent from my |Sent from Outlook|Get Outlook for |Inviato da(?:l mio)? |Scarica Outlook per |Envoyé de(?:puis)? mon |Von meinem .{1,30} gesendet|Enviado desde mi )/im,
  // Legal notices under a signature, often in another language than the message.
  /^(?:this (?:e-?mail|message|communication)\b[^\n]{0,120}\b(?:confidential|intended|privileged)|confidentiality notice|disclaimer\s*:|le informazioni contenute in quest|questo messaggio[^\n]{0,80}\b(?:riservat|confidenzial)|ai sensi del (?:d\.?\s?lgs|regolamento|gdpr))/im,
];

/** The text above the signature (and above the legal notice under it). Kept whole when nothing else is left. */
export function stripSignature(text: string): string {
  let cut = text.length;
  for (const pattern of SIGNATURE_STARTS) {
    const match = pattern.exec(text);
    if (match && match.index < cut) cut = match.index;
  }
  if (cut === text.length) return text;
  const above = text.slice(0, cut).trim();
  return above || text;
}

/** Web addresses, e-mail addresses and numbers say nothing about the language. */
function lettersOnly(text: string): string {
  return text
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/\S+@\S+\.\S+/g, " ")
    .replace(/\S*\d\S*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The beginning of the text, ending between two words. */
function sample(text: string): string {
  if (text.length <= SAMPLE_CHARS) return text;
  const end = text.lastIndexOf(" ", SAMPLE_CHARS);
  return text.slice(0, end > 0 ? end : SAMPLE_CHARS);
}

function detectOwnText(ownText: string): DetectedLanguage | null {
  const text = sample(lettersOnly(ownText));
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters === 0) return null;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const needed = latin * 2 >= letters ? MIN_DETECT_LETTERS : MIN_DETECT_LETTERS_OTHER_SCRIPTS;
  if (letters < needed) return null;

  const ranked = francAll(text, { only: CANDIDATES, minLength: 10 });
  const best = ranked[0];
  if (!best) return null;
  const lang = ISO_639_1[best[0]];
  if (!lang) return null;

  const confidence = Math.round((1 - (ranked[1]?.[1] ?? 0)) * 1000) / 1000;
  if (confidence < MIN_CONFIDENCE) return null;
  return { lang, confidence };
}

/**
 * The language of a plain text, as an ISO 639-1 code. Quoted replies and the
 * signature are left out first. Returns null when the text is too short
 * (under about 60 letters) or no language stands out.
 */
export function detectLanguage(text: string): DetectedLanguage | null {
  if (!text?.trim()) return null;
  return detectOwnText(stripSignature(stripQuotedReply(text)));
}

/** The language of what the sender of a message wrote (a forwarded message counts as content). */
export function detectMessageLanguage(message: {
  subject: string | null;
  bodyHtml: string | null;
  bodyText: string | null;
}): DetectedLanguage | null {
  const raw = message.bodyText?.trim()
    ? message.bodyText
    : message.bodyHtml
      ? htmlToPlainText(message.bodyHtml)
      : "";
  if (!raw.trim()) return null;
  return detectOwnText(stripSignature(stripQuotedReply(raw, { forwarded: isForwardSubject(message.subject) })));
}
