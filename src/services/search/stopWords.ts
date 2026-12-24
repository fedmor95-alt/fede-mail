/**
 * Words that say nothing about what a mail is about, in Italian and in
 * English: articles, prepositions, pronouns, auxiliaries, question words,
 * the verbs and nouns people use to ask ("trova", "riassumi", "tell",
 * "mail"), the words that only say how many or how recent ("tutte",
 * "ultime", "oggi": a date is not found by its name), and what an
 * apostrophe leaves of a contraction ("dell", "doesn").
 */
export const STOP_WORDS: ReadonlySet<string> = new Set([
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
  "too", "if", "tell", "know", "find", "get", "got", "show", "search",
  "please", "mails", "emails", "message", "messages",
  "give", "summarize", "summarise", "latest", "today", "yesterday",
  "something", "anything", "regarding",
  // English contractions, as the apostrophe leaves them
  "doesn", "don", "didn", "isn", "aren", "wasn", "weren", "won", "wouldn",
  "couldn", "shouldn", "hasn", "haven", "hadn", "ain", "ll", "ve", "re",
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
  "qui", "qua", "lì", "là", "dimmi", "trova", "trovami", "cerca", "cercami",
  "mostra", "mostrami", "so", "sai", "detto", "scritto", "mandato", "inviato",
  "arriva", "arrivata", "arrivato", "ricevuto", "ricevuta", "mail", "email",
  "posta", "messaggio", "messaggi", "dell", "dall", "nell", "sull", "all",
  "qual", "cos", "dov", "quell", "quest",
  "riassumi", "riassumimi", "dammi", "fammi", "elenca", "elencami",
  "tutto", "tutta", "tutti", "tutte", "ultimo", "ultima", "ultimi", "ultime",
  "oggi", "ieri", "qualcosa", "qualche", "riguardo",
]);

export function isStopWord(word: string): boolean {
  return STOP_WORDS.has(word.toLowerCase());
}

/** The terms that are not stop words. */
export function withoutStopWords(terms: string[]): string[] {
  return terms.filter((term) => !isStopWord(term));
}

const EDGE_PUNCTUATION = /^[?!.,;:"«»“”()[\]{}<>]+|[?!.,;:"«»“”()[\]{}<>]+$/g;

/**
 * The words of a question worth searching for: punctuation around them
 * dropped (an address or a file name keeps its dots), elisions split
 * ("dell'ordine" is "ordine"), stop words and single characters left out,
 * each word once, in the order they were written.
 *
 * A word written with a capital letter in the middle of a sentence is a
 * name, whatever the list says: "Will", "May", "IT", "la Posta".
 */
export function significantTerms(text: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  let startsSentence = true;
  for (const piece of text.split(/[\s'’`]+/)) {
    const word = piece.replace(EDGE_PUNCTUATION, "");
    const isName = !startsSentence && /^\p{Lu}/u.test(word);
    if (piece) startsSentence = /[.?!]["»”)\]]*$/.test(piece);
    if ([...word].length < 2 || (!isName && isStopWord(word))) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(word);
  }
  return terms;
}
