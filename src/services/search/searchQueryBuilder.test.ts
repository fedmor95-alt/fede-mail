import { describe, it, expect } from "vitest";
import { buildSearchQuery } from "./searchQueryBuilder";
import type { ParsedSearchQuery } from "./searchParser";

describe("buildSearchQuery", () => {
  it("builds FTS query for free text only", () => {
    const parsed: ParsedSearchQuery = { freeText: "hello world" };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("messages_fts MATCH");
    expect(sql).toContain("ORDER BY rank");
    // Each word quoted (nothing is read as FTS5 syntax); the exact phrase ranks first.
    expect(params[0]).toBe(`"hello world" OR ("hello" AND "world")`);
  });

  it("builds from: filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", from: "john" };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("m.from_address LIKE");
    expect(sql).toContain("m.from_name LIKE");
    expect(params).toContain("john");
  });

  it("builds to: filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", to: "jane" };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("m.to_addresses LIKE");
    expect(params).toContain("jane");
  });

  it("builds subject: filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", subject: "meeting" };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("m.subject LIKE");
    expect(params).toContain("meeting");
  });

  it("builds has:attachment filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", hasAttachment: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("EXISTS (SELECT 1 FROM attachments");
  });

  it("builds is:unread filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", isUnread: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("m.is_read = 0");
  });

  it("builds is:read filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", isRead: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("m.is_read = 1");
  });

  it("builds is:starred filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", isStarred: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("m.is_starred = 1");
  });

  it("builds before: date filter", () => {
    const ts = new Date(2024, 0, 15).getTime();
    const parsed: ParsedSearchQuery = { freeText: "", before: ts };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("m.date < $1");
    expect(params).toContain(ts);
  });

  it("builds after: date filter", () => {
    const ts = new Date(2024, 5, 1).getTime();
    const parsed: ParsedSearchQuery = { freeText: "", after: ts };
    const { sql, params } = buildSearchQuery(parsed);
    // The day itself is included, as in Gmail.
    expect(sql).toContain("m.date >= $1");
    expect(params).toContain(ts);
  });

  it("builds label: filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", label: "work" };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("LOWER(l.name) = LOWER");
    expect(params).toContain("work");
  });

  it("adds account filter when provided", () => {
    const parsed: ParsedSearchQuery = { freeText: "test" };
    const { sql, params } = buildSearchQuery(parsed, "account-123");
    expect(sql).toContain("m.account_id =");
    expect(params).toContain("account-123");
  });

  it("respects limit parameter", () => {
    const parsed: ParsedSearchQuery = { freeText: "test" };
    const { sql, params } = buildSearchQuery(parsed, undefined, 25);
    expect(sql).toContain("LIMIT");
    expect(params[params.length - 1]).toBe(25);
  });

  it("combines free text with operators", () => {
    const parsed: ParsedSearchQuery = {
      freeText: "budget",
      from: "john",
      isUnread: true,
    };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("messages_fts MATCH");
    expect(sql).toContain("m.from_address LIKE");
    expect(sql).toContain("m.is_read = 0");
    expect(params).toContain(`"budget"`);
    expect(params).toContain("john");
  });

  it("uses date DESC ordering when no free text", () => {
    const parsed: ParsedSearchQuery = { freeText: "", isUnread: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("ORDER BY m.date DESC");
    expect(sql).not.toContain("ORDER BY rank");
  });

  it("uses rank ordering when free text present", () => {
    const parsed: ParsedSearchQuery = { freeText: "test", isUnread: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("ORDER BY rank");
  });

  it("uses parameterized queries (no SQL injection)", () => {
    const parsed: ParsedSearchQuery = {
      freeText: "",
      from: "'; DROP TABLE messages; --",
    };
    const { sql, params } = buildSearchQuery(parsed);
    // The value should be in params, not interpolated into SQL
    expect(sql).not.toContain("DROP TABLE");
    expect(params).toContain("'; DROP TABLE messages; --");
  });

  describe("free text", () => {
    it("never passes what was typed to MATCH unquoted", () => {
      const hostile = [
        "mario@rossi.it",
        "re: fattura-2026.pdf",
        "subject:ciao OR NOT (x",
        `dice "ciao`,
        "NEAR(a b) * ^ -",
        "col:umn AND",
        `"); DROP TABLE messages; --`,
      ];
      for (const freeText of hostile) {
        const { sql, params } = buildSearchQuery({ freeText });
        expect(sql).not.toContain("DROP");
        // Only quoted strings joined by AND / OR, with brackets around the AND part.
        const shape = String(params[0]).replace(/"(?:[^"]|"")*"/g, "S");
        expect(shape).toMatch(/^(?:S|S(?: AND S)+|S OR \(S(?: AND S)*\))$/);
      }
    });

    it("asks for every word, and keeps a quoted phrase whole", () => {
      expect(buildSearchQuery({ freeText: "fattura, marzo?" }).params[0]).toBe(
        `"fattura, marzo?" OR ("fattura" AND "marzo")`,
      );
      expect(buildSearchQuery({ freeText: `"saldo finale" rossi` }).params[0]).toBe(`"saldo finale" AND "rossi"`);
      expect(buildSearchQuery({ freeText: "fattura" }).params[0]).toBe(`"fattura"`);
    });

    it("looks for words too short for the index in the subject, sender and preview", () => {
      const { sql, params } = buildSearchQuery({ freeText: "fattura di 5%" }, "acc-1");
      expect(params[0]).toBe(`"fattura di 5%" OR ("fattura")`);
      expect(sql).toContain(
        "(m.subject LIKE $2 ESCAPE '\\' OR m.from_name LIKE $2 ESCAPE '\\' OR m.from_address LIKE $2 ESCAPE '\\' OR m.snippet LIKE $2 ESCAPE '\\')",
      );
      expect(sql).toContain("m.subject LIKE $3 ESCAPE");
      // Wildcards typed by the user are taken literally.
      expect(params.slice(1, 3)).toEqual(["%di%", "%5\\%%"]);
      expect(sql).toContain("m.account_id = $4");
      expect(sql).toContain("ORDER BY rank");
    });

    it("uses no full-text match at all when every word is too short", () => {
      const { sql, params } = buildSearchQuery({ freeText: "ab c" });
      expect(sql).not.toContain("MATCH");
      expect(sql).toContain("FROM messages m");
      expect(sql).toContain("ORDER BY m.date DESC");
      expect(params).toEqual(["%ab%", "%c%", 50]);
    });

    it("with match any, asks for one of the words that carry meaning", () => {
      const { sql, params } = buildSearchQuery(
        { freeText: "quando arriva il pacco di amazon", from: "corriere" },
        undefined,
        20,
        { match: "any" },
      );
      // Short words do not narrow a search where one word is enough; operators still apply.
      expect(sql).not.toContain("m.snippet LIKE");
      expect(sql).toContain("m.from_address LIKE");
      expect(params).toEqual([`"pacco" OR "amazon"`, "corriere", 20]);
    });

    it("with match any, falls back to the stop words when there is nothing else", () => {
      expect(buildSearchQuery({ freeText: "quando arriva" }, undefined, 50, { match: "any" }).params[0]).toBe(
        `"quando" OR "arriva"`,
      );
      const short = buildSearchQuery({ freeText: "ab cd" }, undefined, 50, { match: "any" });
      expect(short.sql).toContain(") OR (");
      expect(short.params).toEqual(["%ab%", "%cd%", 50]);
    });
  });
});
