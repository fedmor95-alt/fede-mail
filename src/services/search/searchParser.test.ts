import { describe, it, expect } from "vitest";
import {
  SEARCH_OPERATORS,
  countSearchOperators,
  formatSearchDate,
  hasSearchCriteria,
  hasSearchOperators,
  parseSearchQuery,
  serializeSearchQuery,
} from "./searchParser";

describe("parseSearchQuery", () => {
  it("parses plain text with no operators", () => {
    const result = parseSearchQuery("hello world");
    expect(result.freeText).toBe("hello world");
    expect(result.from).toBeUndefined();
  });

  it("parses from: operator", () => {
    const result = parseSearchQuery("from:john@example.com");
    expect(result.from).toBe("john@example.com");
    expect(result.freeText).toBe("");
  });

  it("parses to: operator", () => {
    const result = parseSearchQuery("to:jane@example.com");
    expect(result.to).toBe("jane@example.com");
  });

  it("parses subject: operator", () => {
    const result = parseSearchQuery("subject:meeting");
    expect(result.subject).toBe("meeting");
  });

  it("parses has:attachment", () => {
    const result = parseSearchQuery("has:attachment");
    expect(result.hasAttachment).toBe(true);
  });

  it("parses is:unread", () => {
    const result = parseSearchQuery("is:unread");
    expect(result.isUnread).toBe(true);
  });

  it("parses is:read", () => {
    const result = parseSearchQuery("is:read");
    expect(result.isRead).toBe(true);
  });

  it("parses is:starred", () => {
    const result = parseSearchQuery("is:starred");
    expect(result.isStarred).toBe(true);
  });

  it("parses before: date", () => {
    const result = parseSearchQuery("before:2024/01/15");
    expect(result.before).toBeDefined();
    // Milliseconds, like the dates of the messages it is compared with.
    expect(result.before).toBe(new Date(2024, 0, 15).getTime());
  });

  it("parses after: date with dashes", () => {
    const result = parseSearchQuery("after:2024-06-01");
    expect(result.after).toBeDefined();
    expect(result.after).toBe(new Date(2024, 5, 1).getTime());
  });

  it("parses label: operator", () => {
    const result = parseSearchQuery("label:work");
    expect(result.label).toBe("work");
  });

  it("parses quoted values", () => {
    const result = parseSearchQuery('from:"John Doe" subject:"Project Update"');
    expect(result.from).toBe("John Doe");
    expect(result.subject).toBe("Project Update");
  });

  it("combines operators with free text", () => {
    const result = parseSearchQuery("budget report from:john@example.com is:unread");
    expect(result.freeText).toBe("budget report");
    expect(result.from).toBe("john@example.com");
    expect(result.isUnread).toBe(true);
  });

  it("handles multiple operators together", () => {
    const result = parseSearchQuery("from:alice to:bob has:attachment is:starred");
    expect(result.from).toBe("alice");
    expect(result.to).toBe("bob");
    expect(result.hasAttachment).toBe(true);
    expect(result.isStarred).toBe(true);
    expect(result.freeText).toBe("");
  });

  it("allows space after colon in operators", () => {
    const result = parseSearchQuery("from: tom has: attachment");
    expect(result.from).toBe("tom");
    expect(result.hasAttachment).toBe(true);
    expect(result.freeText).toBe("");
  });

  it("handles empty query", () => {
    const result = parseSearchQuery("");
    expect(result.freeText).toBe("");
  });

  it("ignores invalid has: values", () => {
    const result = parseSearchQuery("has:nothing");
    expect(result.hasAttachment).toBeUndefined();
  });

  it("ignores invalid is: values", () => {
    const result = parseSearchQuery("is:banana");
    expect(result.isUnread).toBeUndefined();
    expect(result.isRead).toBeUndefined();
    expect(result.isStarred).toBeUndefined();
  });

  it("ignores invalid date formats", () => {
    const result = parseSearchQuery("before:notadate");
    expect(result.before).toBeUndefined();
  });

  it("ignores dates that do not exist instead of moving them to another month", () => {
    expect(parseSearchQuery("after:2026/02/31").after).toBeUndefined();
    expect(parseSearchQuery("before:2026/13/01").before).toBeUndefined();
    expect(parseSearchQuery("before:2026/00/10").before).toBeUndefined();
    expect(parseSearchQuery("after:2026/3/1x").after).toBeUndefined();
    expect(parseSearchQuery("after:2026/3/1").after).toBe(new Date(2026, 2, 1).getTime());
  });

  it("reads operator names whatever their case", () => {
    const result = parseSearchQuery("FROM:anna Is:UNREAD Has:Attachment");
    expect(result).toEqual({ freeText: "", from: "anna", isUnread: true, hasAttachment: true });
  });
});

describe("SEARCH_OPERATORS", () => {
  it("lists exactly the operators the parser understands", () => {
    expect(SEARCH_OPERATORS.map((op) => op.name)).toEqual([
      "from", "to", "subject", "has", "is", "after", "before", "label",
    ]);
    // Every listed operator is recognised by the parser, and nothing else is.
    for (const op of SEARCH_OPERATORS) expect(hasSearchOperators(`${op.name}:x`)).toBe(true);
    expect(hasSearchOperators("cc:x in:inbox filename:pdf older_than:7d")).toBe(false);
  });

  it("names the accepted values of has: and is:, each of which the parser accepts", () => {
    const has = SEARCH_OPERATORS.find((op) => op.name === "has");
    const is = SEARCH_OPERATORS.find((op) => op.name === "is");
    expect(has?.values).toEqual(["attachment"]);
    expect(is?.values).toEqual(["unread", "read", "starred"]);
    expect(has?.syntax).toBe("has:attachment");
    expect(is?.syntax).toBe("is:unread | is:read | is:starred");
    for (const value of [...(has?.values ?? []).map((v) => `has:${v}`), ...(is?.values ?? []).map((v) => `is:${v}`)]) {
      expect(countSearchOperators(parseSearchQuery(value))).toBe(1);
    }
  });
});

describe("countSearchOperators / hasSearchCriteria", () => {
  it("counts the operators that took effect", () => {
    expect(countSearchOperators(parseSearchQuery("ciao"))).toBe(0);
    expect(countSearchOperators(parseSearchQuery("from:a to:b is:unread after:2026/01/01 ciao"))).toBe(4);
    // Recognised, but with a value that means nothing.
    expect(countSearchOperators(parseSearchQuery("has:nothing is:banana before:boh"))).toBe(0);
  });

  it("tells a query that selects something from one that does not", () => {
    expect(hasSearchCriteria(parseSearchQuery("ciao"))).toBe(true);
    expect(hasSearchCriteria(parseSearchQuery("is:starred"))).toBe(true);
    expect(hasSearchCriteria(parseSearchQuery("has:nothing"))).toBe(false);
    expect(hasSearchCriteria(parseSearchQuery("   "))).toBe(false);
  });

  it("does not take punctuation alone for something to search", () => {
    for (const text of ["??", "...", `""`, "()", "« »", "?!", ":)", "''"]) {
      expect(hasSearchCriteria(parseSearchQuery(text)), text).toBe(false);
    }
    expect(hasSearchCriteria(parseSearchQuery("5G"))).toBe(true);
    expect(hasSearchCriteria(parseSearchQuery("?? is:unread"))).toBe(true);
  });
});

describe("operator values and quote marks", () => {
  it("ignores an operator whose value is only quote marks", () => {
    expect(parseSearchQuery(`from:""`)).toEqual({ freeText: "" });
    expect(parseSearchQuery(`subject:" ciao`)).toEqual({ freeText: "ciao" });
    expect(hasSearchCriteria(parseSearchQuery(`label:""`))).toBe(false);
  });

  it("never keeps a quote mark in a value", () => {
    // A quote opened before the operator closes after its value.
    expect(parseSearchQuery(`"hello from:mario"`)).toEqual({ freeText: `"hello`, from: "mario" });
    expect(parseSearchQuery(`to:"anna`)).toEqual({ freeText: "", to: "anna" });
  });
});

describe("serializeSearchQuery", () => {
  it("writes every operator in one fixed order, free text first", () => {
    const parsed = parseSearchQuery(
      "before:2026/04/01 is:starred fattura label:Lavoro has:attachment from:rossi after:2026-03-01 is:unread to:anna subject:saldo is:read",
    );
    expect(serializeSearchQuery(parsed)).toBe(
      "fattura from:rossi to:anna subject:saldo label:Lavoro has:attachment is:unread is:read is:starred after:2026/03/01 before:2026/04/01",
    );
  });

  it("quotes values with spaces and reads back to the same query", () => {
    const queries = [
      "from:rossi has:attachment after:2026/03/01",
      `contratto affitto from:"Mario Rossi" label:"Fatture 2026"`,
      `"saldo finale" subject:"ordine 12" is:unread before:2025/12/31`,
      "is:starred",
      "solo parole",
    ];
    for (const query of queries) {
      const parsed = parseSearchQuery(query);
      const written = serializeSearchQuery(parsed);
      expect(parseSearchQuery(written)).toEqual(parsed);
      expect(serializeSearchQuery(parseSearchQuery(written))).toBe(written);
    }
    expect(serializeSearchQuery(parseSearchQuery(`from:"Mario Rossi"`))).toBe(`from:"Mario Rossi"`);
  });

  it("stays the same query when the text ends with the bare name of an operator", () => {
    for (const query of ["has:attachment from:", "is:unread to:", "ciao subject: after:2026/03/01", "from:"]) {
      const parsed = parseSearchQuery(query);
      const written = serializeSearchQuery(parsed);
      expect(parseSearchQuery(written), query).toEqual(parsed);
      expect(serializeSearchQuery(parseSearchQuery(written))).toBe(written);
    }
    // The text goes last, where nothing can be taken for the operator's value.
    expect(serializeSearchQuery(parseSearchQuery("has:attachment from:"))).toBe("has:attachment from:");
    expect(serializeSearchQuery(parseSearchQuery("is:unread to:"))).toBe("is:unread to:");
  });

  it("writes nothing for an empty query", () => {
    expect(serializeSearchQuery({ freeText: "  " })).toBe("");
  });

  it("writes dates as local days", () => {
    expect(formatSearchDate(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026/01/05");
    expect(serializeSearchQuery({ freeText: "", after: new Date(2026, 11, 1).getTime() })).toBe("after:2026/12/01");
  });
});

describe("hasSearchOperators", () => {
  it("returns true for queries with operators", () => {
    expect(hasSearchOperators("from:test")).toBe(true);
    expect(hasSearchOperators("is:unread hello")).toBe(true);
    expect(hasSearchOperators("has:attachment")).toBe(true);
  });

  it("returns false for plain text", () => {
    expect(hasSearchOperators("hello world")).toBe(false);
    expect(hasSearchOperators("just searching")).toBe(false);
  });
});
