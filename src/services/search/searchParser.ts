/**
 * Parses search query strings with operator support.
 * Supported operators: from:, to:, subject:, has:attachment, is:unread, is:read,
 * is:starred, before:, after:, label:
 */
import { splitFreeText } from "./ftsQuery";

export interface ParsedSearchQuery {
  freeText: string;
  from?: string;
  to?: string;
  subject?: string;
  hasAttachment?: boolean;
  isUnread?: boolean;
  isRead?: boolean;
  isStarred?: boolean;
  /** Local midnight of the day, in milliseconds (the unit of `messages.date`). */
  before?: number;
  /** Local midnight of the day, in milliseconds (the unit of `messages.date`). */
  after?: number;
  label?: string;
}

type FlagField = "hasAttachment" | "isUnread" | "isRead" | "isStarred";

/** The values `has:` and `is:` accept, and the field each one sets. */
const FLAG_VALUES = {
  has: { attachment: "hasAttachment" },
  is: { unread: "isUnread", read: "isRead", starred: "isStarred" },
} as const satisfies Record<string, Record<string, FlagField>>;

export type SearchOperatorName = "from" | "to" | "subject" | "has" | "is" | "after" | "before" | "label";

export interface SearchOperatorDef {
  name: SearchOperatorName;
  /** How it is written. */
  syntax: string;
  /** What it selects, in English: it is read by a model, never shown. */
  meaning: string;
  /** The only values accepted, for operators that take a fixed set. */
  values?: readonly string[];
}

/**
 * Every operator the search understands. The parser is built from this
 * list, and so is the description of the syntax given to a model that
 * writes queries: the two cannot drift apart.
 */
export const SEARCH_OPERATORS: readonly SearchOperatorDef[] = [
  { name: "from", syntax: "from:<name or address>", meaning: "the sender's name or address contains the value" },
  { name: "to", syntax: "to:<name or address>", meaning: "a recipient's address contains the value" },
  { name: "subject", syntax: "subject:<text>", meaning: "the subject contains the value" },
  {
    name: "has",
    syntax: Object.keys(FLAG_VALUES.has).map((value) => `has:${value}`).join(" | "),
    meaning: "the message has an attachment",
    values: Object.keys(FLAG_VALUES.has),
  },
  {
    name: "is",
    syntax: Object.keys(FLAG_VALUES.is).map((value) => `is:${value}`).join(" | "),
    meaning: "the message is unread, already read, or starred",
    values: Object.keys(FLAG_VALUES.is),
  },
  { name: "after", syntax: "after:YYYY/MM/DD", meaning: "received on that day or later" },
  { name: "before", syntax: "before:YYYY/MM/DD", meaning: "received before that day (the day itself is not included)" },
  { name: "label", syntax: "label:<label name>", meaning: "the conversation carries that label" },
];

const OPERATOR_REGEX = new RegExp(
  `(?:^|\\s)(${SEARCH_OPERATORS.map((op) => op.name).join("|")}):\\s*(?:"([^"]+)"|(\\S+))`,
  "gi",
);

/**
 * Parse a date string like YYYY/MM/DD or YYYY-MM-DD into the timestamp of
 * that day's local midnight, in milliseconds. Returns undefined if the
 * string is not a real date (2026/02/31 is not one).
 */
function parseDateToTimestamp(dateStr: string): number | undefined {
  const parts = dateStr.replace(/-/g, "/").split("/");
  if (parts.length !== 3) return undefined;
  if (!parts.every((part) => /^\d+$/.test(part))) return undefined;
  const year = parseInt(parts[0]!, 10);
  const month = parseInt(parts[1]!, 10);
  const day = parseInt(parts[2]!, 10);
  const date = new Date(year, month - 1, day);
  if (isNaN(date.getTime())) return undefined;
  // The Date constructor turns the 31st of February into a day of March.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
  return date.getTime();
}

export function parseSearchQuery(input: string): ParsedSearchQuery {
  const result: ParsedSearchQuery = { freeText: "" };

  // Extract operators and collect remaining free text
  let remaining = input;
  let match: RegExpExecArray | null;

  // Reset regex lastIndex
  OPERATOR_REGEX.lastIndex = 0;

  const matches: { start: number; end: number }[] = [];

  while ((match = OPERATOR_REGEX.exec(input)) !== null) {
    const operator = match[1]!.toLowerCase();
    // A quote mark is never part of a value: `from:""` and `from:"` say nothing.
    const value = (match[2] ?? match[3] ?? "").replace(/"/g, "").trim();

    matches.push({ start: match.index, end: match.index + match[0].length });

    switch (operator) {
      case "from":
        if (value) result.from = value;
        break;
      case "to":
        if (value) result.to = value;
        break;
      case "subject":
        if (value) result.subject = value;
        break;
      case "has":
      case "is": {
        const fields: Record<string, FlagField> = FLAG_VALUES[operator];
        const field = fields[value.toLowerCase()];
        if (field) result[field] = true;
        break;
      }
      case "before": {
        const ts = parseDateToTimestamp(value);
        if (ts !== undefined) result.before = ts;
        break;
      }
      case "after": {
        const ts = parseDateToTimestamp(value);
        if (ts !== undefined) result.after = ts;
        break;
      }
      case "label":
        if (value) result.label = value;
        break;
    }
  }

  // Build free text by removing matched operator segments
  // Process matches in reverse to preserve indices
  remaining = input;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]!;
    remaining = remaining.slice(0, m.start) + remaining.slice(m.end);
  }

  result.freeText = remaining.replace(/\s+/g, " ").trim();
  return result;
}

/**
 * Returns true if the query string contains any search operators.
 */
export function hasSearchOperators(query: string): boolean {
  OPERATOR_REGEX.lastIndex = 0;
  return OPERATOR_REGEX.test(query);
}

/** How many operators of the query took effect (free text does not count). */
export function countSearchOperators(parsed: ParsedSearchQuery): number {
  return [
    parsed.from,
    parsed.to,
    parsed.subject,
    parsed.label,
    parsed.hasAttachment,
    parsed.isUnread,
    parsed.isRead,
    parsed.isStarred,
    parsed.before !== undefined,
    parsed.after !== undefined,
  ].filter(Boolean).length;
}

/**
 * Whether the query selects anything at all: an operator that took effect,
 * or text with at least one word in it (punctuation alone is not a word).
 */
export function hasSearchCriteria(parsed: ParsedSearchQuery): boolean {
  if (countSearchOperators(parsed) > 0) return true;
  const { terms, shortTerms } = splitFreeText(parsed.freeText);
  return terms.length + shortTerms.length > 0;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** The day of a timestamp as the date operators write it: YYYY/MM/DD, local time. */
export function formatSearchDate(timestamp: number): string {
  const d = new Date(timestamp);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function operatorValue(value: string): string {
  const clean = value.replace(/"/g, "").replace(/\s+/g, " ").trim();
  return /\s/.test(clean) ? `"${clean}"` : clean;
}

const BARE_OPERATOR_AT_END = new RegExp(`(?:^|\\s)(?:${SEARCH_OPERATORS.map((op) => op.name).join("|")}):$`, "i");

/**
 * The query written back as text, in one fixed order (the free text, then
 * the operators): parsing the result gives the same query again. Values
 * with spaces are quoted.
 */
export function serializeSearchQuery(parsed: ParsedSearchQuery): string {
  const parts: string[] = [];
  const freeText = parsed.freeText.replace(/\s+/g, " ").trim();
  // Text that ends with the bare name of an operator ("from:") would take
  // whatever is written after it as its value: it goes last instead.
  const freeTextLast = BARE_OPERATOR_AT_END.test(freeText);
  if (freeText && !freeTextLast) parts.push(freeText);

  const valued: [SearchOperatorName, string | undefined][] = [
    ["from", parsed.from],
    ["to", parsed.to],
    ["subject", parsed.subject],
    ["label", parsed.label],
  ];
  for (const [name, value] of valued) {
    const written = value ? operatorValue(value) : "";
    if (written) parts.push(`${name}:${written}`);
  }

  if (parsed.hasAttachment) parts.push("has:attachment");
  if (parsed.isUnread) parts.push("is:unread");
  if (parsed.isRead) parts.push("is:read");
  if (parsed.isStarred) parts.push("is:starred");
  if (parsed.after !== undefined) parts.push(`after:${formatSearchDate(parsed.after)}`);
  if (parsed.before !== undefined) parts.push(`before:${formatSearchDate(parsed.before)}`);
  if (freeText && freeTextLast) parts.push(freeText);

  return parts.join(" ");
}
