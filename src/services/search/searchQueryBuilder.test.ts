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
    expect(sql).toContain("(m.from_address LIKE $1 ESCAPE '\\' OR m.from_name LIKE $1 ESCAPE '\\')");
    expect(params).toContain("%john%");
  });

  it("builds to: filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", to: "jane" };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("m.to_addresses LIKE $1 ESCAPE '\\'");
    expect(params).toContain("%jane%");
  });

  it("builds subject: filter", () => {
    const parsed: ParsedSearchQuery = { freeText: "", subject: "meeting" };
    const { sql, params } = buildSearchQuery(parsed);
    expect(sql).toContain("m.subject LIKE $1 ESCAPE '\\'");
    expect(params).toContain("%meeting%");
  });

  it("takes % and _ in an operator's value literally", () => {
    expect(buildSearchQuery({ freeText: "", subject: "100%" }).params[0]).toBe("%100\\%%");
    expect(buildSearchQuery({ freeText: "", from: "a_b" }).params[0]).toBe("%a\\_b%");
    expect(buildSearchQuery({ freeText: "", to: "x\\y" }).params[0]).toBe("%x\\\\y%");
  });

  it("cuts an operator's value that no LIKE pattern could hold", () => {
    const long = "a".repeat(60_000);
    for (const parsed of [
      { freeText: "", from: long },
      { freeText: "", to: long },
      { freeText: "", subject: long },
      { freeText: "", label: long },
    ]) {
      const value = String(buildSearchQuery(parsed).params[0]);
      expect(value.length).toBeLessThanOrEqual(202);
    }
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
    expect(params).toContain("%john%");
  });

  it("uses date DESC ordering when no free text", () => {
    const parsed: ParsedSearchQuery = { freeText: "", isUnread: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("ORDER BY m.date DESC");
    expect(sql).not.toContain("ORDER BY rank");
  });

  it("uses rank ordering when free text present, the newest first among equals", () => {
    const parsed: ParsedSearchQuery = { freeText: "test", isUnread: true };
    const { sql } = buildSearchQuery(parsed);
    expect(sql).toContain("ORDER BY rank, m.date DESC");
  });

  it("uses parameterized queries (no SQL injection)", () => {
    const parsed: ParsedSearchQuery = {
      freeText: "",
      from: "'; DROP TABLE messages; --",
    };
    const { sql, params } = buildSearchQuery(parsed);
    // The value should be in params, not interpolated into SQL
    expect(sql).not.toContain("DROP TABLE");
    expect(params).toContain("%'; DROP TABLE messages; --%");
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

    const likeAnywhere = (n: number) =>
      ["m.subject", "m.from_name", "m.from_address", "m.snippet", "m.body_text"]
        .map((column) => `${column} LIKE $${n} ESCAPE '\\'`)
        .join(" OR ");
    const hasPhrase = (n: number) => `m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH $${n})`;

    it("does not ask for articles and prepositions too short for the index", () => {
      const { sql, params } = buildSearchQuery({ freeText: "la fattura di marzo" }, "acc-1");
      // They still count for the text as typed, which ranks first.
      expect(params).toEqual([`"la fattura di marzo" OR ("fattura" AND "marzo")`, "acc-1", 50]);
      expect(sql).not.toContain("LIKE");
    });

    it("looks for the other short words wherever the index looks, unless the text is there as typed", () => {
      const { sql, params } = buildSearchQuery({ freeText: "fattura di 5%" }, "acc-1");
      expect(params[0]).toBe(`"fattura di 5%" OR ("fattura")`);
      // Either the message has the whole text, or it has the short word somewhere.
      expect(sql).toContain(`AND (${hasPhrase(2)} OR ((${likeAnywhere(3)}))) AND m.account_id = $4`);
      // Wildcards typed by the user are taken literally.
      expect(params.slice(1)).toEqual([`"fattura di 5%"`, "%5\\%%", "acc-1", 50]);
      expect(sql).toContain("ORDER BY rank");
    });

    it("has no text as typed to fall back on when the text has quotes of its own", () => {
      const { sql, params } = buildSearchQuery({ freeText: `"saldo finale" 5G` });
      expect(params).toEqual([`"saldo finale"`, "%5G%", 50]);
      expect(sql).toContain(`messages_fts MATCH $1 AND ((${likeAnywhere(2)}))`);
    });

    it("joins no full-text index when every word is too short", () => {
      const { sql, params } = buildSearchQuery({ freeText: "ab c" });
      expect(sql).toContain("FROM messages m");
      expect(sql).toContain(`WHERE (${hasPhrase(1)} OR ((${likeAnywhere(2)}) AND (${likeAnywhere(3)})))`);
      expect(sql).toContain("ORDER BY m.date DESC");
      expect(params).toEqual([`"ab c"`, "%ab%", "%c%", 50]);

      // One short word has no "as typed" form the index could find.
      const one = buildSearchQuery({ freeText: "5G" });
      expect(one.sql).not.toContain("MATCH");
      expect(one.params).toEqual(["%5G%", 50]);
    });

    it("asks for short articles when the text has nothing else", () => {
      expect(buildSearchQuery({ freeText: "il" }).params).toEqual(["%il%", 50]);
    });

    it("looks for a handful of short words at most", () => {
      const letters = "b c d e f g h j k l m n p q r s t u v w x y z".split(" ");
      const { sql, params } = buildSearchQuery({ freeText: letters.join(" ") });
      expect(sql.match(/m\.subject LIKE/g)).toHaveLength(8);
      // The text as typed, eight words, the limit.
      expect(params).toHaveLength(10);
    });

    it("finds nothing for text that has no word in it", () => {
      for (const freeText of ["??", "...", `""`, "()", "« »", "?!", "\u0000\u0000"]) {
        const { sql, params } = buildSearchQuery({ freeText }, "acc-1");
        expect(sql, freeText).toContain("WHERE 0 AND m.account_id = $1");
        expect(params).toEqual(["acc-1", 50]);
      }
      // Next to an operator it is simply not text: the operator selects.
      expect(buildSearchQuery({ freeText: "??", isUnread: true }).sql).not.toContain("WHERE 0");
      // No text at all is not a search for nothing.
      expect(buildSearchQuery({ freeText: "" }, "acc-1").sql).not.toContain("WHERE 0");
    });

    it("can give one row per conversation, the newest first", () => {
      const { sql, params } = buildSearchQuery({ freeText: "fattura marzo", from: "rossi" }, "acc-1", 20, {
        perThread: true,
      });
      expect(sql).toContain("PARTITION BY m.account_id, m.thread_id ORDER BY m.date DESC");
      expect(sql).toContain(`WHERE ${hasPhrase(1)} AND m.account_id = $2`);
      expect(sql).toContain("WHERE place = 1");
      expect(sql).toMatch(/ORDER BY date DESC\s+LIMIT \$4$/);
      expect(params).toEqual([`"fattura marzo" OR ("fattura" AND "marzo")`, "acc-1", "%rossi%", 20]);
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
      expect(params).toEqual([`"pacco" OR "amazon"`, "%corriere%", 20]);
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
