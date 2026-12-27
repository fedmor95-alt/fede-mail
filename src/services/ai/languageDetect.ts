import { francAll } from "franc";
import { htmlToPlainText, isForwardSubject, stripQuotedReply } from "./context";
import { normalizeLanguage } from "./languageNames";

/**
 * Which language a text is written in, worked out on this computer from the
 * letter patterns of the text (franc, MIT): nothing is sent anywhere.
 */

/** The languages looked for, and the two-letter code each is reported with. */
const ISO_639_1: Record<string, string> = {
  // Latin script
  ita: "it", eng: "en", fra: "fr", deu: "de", spa: "es", por: "pt", nld: "nl", pol: "pl", ron: "ro",
  swe: "sv", dan: "da", nob: "no", fin: "fi", cat: "ca", tur: "tr", ces: "cs", slk: "sk", hun: "hu",
  hrv: "hr", ind: "id", vie: "vi",
  // Cyrillic
  rus: "ru", ukr: "uk", bul: "bg",
  // Arabic script
  arb: "ar", pes: "fa", urd: "ur",
  // Scripts used by one language
  heb: "he", hin: "hi", cmn: "zh", jpn: "ja", kor: "ko", ell: "el", tha: "th", ben: "bn", tam: "ta", tel: "te",
};
const CANDIDATES = Object.keys(ISO_639_1);

/** Latin-script text shorter than this (in letters) is not judged. */
export const MIN_DETECT_LETTERS = 60;
/** Scripts that narrow the choice to a few languages need less text. */
const MIN_DETECT_LETTERS_OTHER_SCRIPTS = 24;
/** The detector reads about this much; the start of a message is where its own text is. */
const SAMPLE_CHARS = 2000;
/**
 * The text is judged a stretch at a time, each about this long, and the
 * results are averaged. The detector's scores shrink as a text gets longer:
 * judged whole, a long message would look closer to every language than a
 * short one, and no fixed threshold could hold for both.
 */
const STRETCH_CHARS = 220;
/** The opening lines are judged by themselves only when at least this many letters follow them. */
const MIN_LETTERS_AFTER_OPENING = 40;
/** Below this the opening lines could be in two languages just as well: they are not used. */
const MIN_OPENING_CONFIDENCE = 0.02;

/** The name of the detected language is trusted (shown, remembered) only from this confidence up. */
export const MIN_OFFER_CONFIDENCE = 0.05;
/** A translation is offered only when the text is at least this far from the reader's language. */
export const MIN_OFFER_DISTANCE = 0.12;
/** A translation starts by itself only when the text is at least this far from the reader's language. */
export const MIN_AUTO_DISTANCE = 0.2;
/**
 * When the opening lines, judged by themselves, are in the same foreign
 * language as the whole text, this distance is enough to offer: languages
 * close to the reader's (Spanish or Portuguese for an Italian) stay near it
 * however long the message is.
 */
export const MIN_AGREED_DISTANCE = 0.07;

export interface DetectedLanguage {
  /** ISO 639-1 code of the language the text resembles most. */
  lang: string;
  /**
   * From 0 to 1: how far the second-best language is from the best one
   * (1 when the script itself leaves no other candidate). Low between
   * languages that look alike (Danish and Norwegian, Spanish and Catalan):
   * the text is foreign all the same, only its name is uncertain.
   */
  confidence: number;
  /**
   * How far the text is from each of the other languages, from 0 (as close
   * as the detected one) to 1. A language that is not listed is as far as
   * can be: read it with `languageDistance`.
   */
  distances: Record<string, number>;
  /**
   * The language of the opening lines alone, when they are long enough to be
   * judged by themselves and the text goes on after them; otherwise null.
   * It differs from `lang` when a message in one language carries a long
   * notice, or pasted text, in another.
   */
  openingLang: string | null;
}

const SIGNATURE_STARTS = [
  // The conventional delimiter: two dashes (and a space) alone on a line.
  /^--[ \t]?$/m,
  /^(?:Sent from my |Sent from Outlook|Get Outlook for |Inviato da(?:l mio)? |Scarica Outlook per |Envoyé de(?:puis)? mon |Von meinem .{1,30} gesendet|Enviado desde mi )/im,
  // Legal and "think before printing" notices under a signature, often in another language than the message.
  /^(?:this (?:e-?mail|message|communication)\b[^\n]{0,120}\b(?:confidential|intended|privileged)|the information (?:contained |included )?in this (?:e-?mail|message|communication)|the contents? of this (?:e-?mail|message|communication)|if you are not the intended recipient|if you (?:have )?received this (?:e-?mail|message|communication) in error|please consider the environment|think before you print|confidentiality notice|disclaimer\s*:|le informazioni contenute in quest|questo messaggio[^\n]{0,80}\b(?:riservat|confidenzial)|ai sensi del (?:d\.?\s?lgs|regolamento|gdpr)|prima di stampare|rispetta l['’]ambiente|non stampare questa (?:e-?mail|mail))/im,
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

function countLetters(text: string): number {
  return text.match(/\p{L}/gu)?.length ?? 0;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** A text cut into stretches of about `STRETCH_CHARS`, between words; a short tail joins the stretch before it. */
function stretches(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > STRETCH_CHARS * 1.5) {
    const space = rest.lastIndexOf(" ", STRETCH_CHARS);
    const end = space > STRETCH_CHARS / 2 ? space : STRETCH_CHARS;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Ranks the candidate languages for a text already reduced to its letters. Null when it is too short. */
function rank(text: string): Omit<DetectedLanguage, "openingLang"> | null {
  const letters = countLetters(text);
  if (letters === 0) return null;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const needed = latin * 2 >= letters ? MIN_DETECT_LETTERS : MIN_DETECT_LETTERS_OTHER_SCRIPTS;
  if (letters < needed) return null;

  // For each language, how far the text is from it: 0 for the best one of a stretch, up to 1.
  const far = new Map<string, number>();
  let judged = 0;
  for (const stretch of stretches(text)) {
    // Best first; scores go from 1 (the best) down.
    const ranked = francAll(stretch, { only: CANDIDATES, minLength: 10 });
    if (!ranked[0] || !ISO_639_1[ranked[0][0]]) continue;
    const scores = new Map<string, number>();
    for (const [code, score] of ranked) {
      const lang = ISO_639_1[code];
      if (lang && !scores.has(lang)) scores.set(lang, score);
    }
    // A language the stretch's script rules out is as far as can be.
    for (const lang of new Set([...far.keys(), ...scores.keys()])) {
      const before = far.get(lang) ?? judged;
      far.set(lang, before + (1 - (scores.get(lang) ?? 0)) * stretch.length);
    }
    judged += stretch.length;
  }
  if (judged === 0) return null;

  const ordered = [...far.entries()].map(([lang, sum]) => [lang, sum / judged] as const).sort((a, b) => a[1] - b[1]);
  const best = ordered[0];
  if (!best) return null;
  const distances: Record<string, number> = {};
  for (const [lang, value] of ordered.slice(1)) distances[lang] = round(Math.min(1, value - best[1]));
  const runnerUp = ordered[1];
  return { lang: best[0], confidence: runnerUp ? round(Math.min(1, runnerUp[1] - best[1])) : 1, distances };
}

/**
 * The first sentences of a text, up to where they hold enough letters to be
 * judged by themselves. Null when little or nothing follows them.
 */
function openingOf(text: string): string | null {
  const sentences = text.match(/[^.!?:;\n]+[.!?:;]*\s*/g) ?? [];
  let opening = "";
  let used = 0;
  for (const sentence of sentences) {
    opening += sentence;
    used++;
    if (countLetters(lettersOnly(opening)) >= MIN_DETECT_LETTERS) break;
  }
  const rest = sentences.slice(used).join("");
  return countLetters(lettersOnly(rest)) >= MIN_LETTERS_AFTER_OPENING ? opening : null;
}

function detectOwnText(ownText: string): DetectedLanguage | null {
  const whole = rank(sample(lettersOnly(ownText)));
  if (!whole) return null;

  const opening = openingOf(ownText);
  const start = opening ? rank(lettersOnly(opening)) : null;
  const openingLang = start && start.confidence >= MIN_OPENING_CONFIDENCE ? start.lang : null;
  return { ...whole, openingLang };
}

/**
 * The language of a plain text, as an ISO 639-1 code. Quoted replies and the
 * signature are left out first. Returns null when the text is too short
 * (under about 60 letters) to say anything. When two languages fit almost
 * equally the best one is returned with a low `confidence`.
 */
export function detectLanguage(text: string): DetectedLanguage | null {
  if (!text?.trim()) return null;
  return detectOwnText(stripSignature(stripQuotedReply(text)));
}

/**
 * The language of what the sender of a message wrote (a forwarded message
 * counts as content). Read on the body the reader shows and the translation
 * works on: the HTML one when there is one, otherwise the plain text. The
 * two can be in different languages ("To view this e-mail as a web page…").
 */
export function detectMessageLanguage(message: {
  subject: string | null;
  bodyHtml: string | null;
  bodyText: string | null;
}): DetectedLanguage | null {
  const raw = message.bodyHtml?.trim() ? htmlToPlainText(message.bodyHtml) : (message.bodyText ?? "");
  if (!raw.trim()) return null;
  return detectOwnText(stripSignature(stripQuotedReply(raw, { forwarded: isForwardSubject(message.subject) })));
}

/** How far a detected text is from `lang`: 0 when it is that language, up to 1. */
export function languageDistance(detected: DetectedLanguage, lang: string): number {
  const code = normalizeLanguage(lang);
  if (code === detected.lang) return 0;
  return detected.distances[code] ?? 1;
}

export interface TranslationAdvice {
  /** The text is in another language than the reader's: a translation can be offered. */
  offer: boolean;
  /**
   * The language to name in the offer and to remember "always"/"never" for;
   * null when the text is foreign but which language it is cannot be told
   * (or when nothing is offered).
   */
  sourceLang: string | null;
  /** Foreign beyond doubt: a language the reader always wants translated may start by itself. */
  auto: boolean;
}

const NO_ADVICE: TranslationAdvice = Object.freeze({ offer: false, sourceLang: null, auto: false });

/**
 * Whether a text in the detected language is worth offering to translate
 * into `targetLang`. What counts is how far the text is from the reader's
 * own language, not how sure its name is: mail in the reader's language
 * that is full of foreign product names, or that ends in a foreign legal
 * notice, stays close to it and is left alone. A translation starts by
 * itself only with more evidence than an offer needs.
 */
export function translationAdvice(detected: DetectedLanguage | null, targetLang: string): TranslationAdvice {
  const target = normalizeLanguage(targetLang);
  if (!detected || !target || detected.lang === target) return NO_ADVICE;
  // What the sender wrote first is in the reader's language: the rest is a notice or pasted text.
  if (detected.openingLang === target) return NO_ADVICE;
  const distance = languageDistance(detected, target);
  // The opening lines, by themselves, say the same as the whole text.
  const agreed = detected.openingLang === detected.lang;
  if (distance < (agreed ? MIN_AGREED_DISTANCE : MIN_OFFER_DISTANCE)) return NO_ADVICE;

  const sourceLang = detected.confidence >= MIN_OFFER_CONFIDENCE ? detected.lang : null;
  return { offer: true, sourceLang, auto: sourceLang !== null && (agreed || distance >= MIN_AUTO_DISTANCE) };
}
