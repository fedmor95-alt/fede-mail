/**
 * A real SQLite (the one built into Node) on a database in memory, behind
 * the two calls the app's database layer uses. For tests of what SQL really
 * does (full-text matching, date filters), which a fake that only records
 * calls cannot show. Use with `// @vitest-environment node` and a mocked
 * `getDb` that resolves to `open().db`.
 */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[]; run(...params: unknown[]): { changes: number | bigint } };
  close(): void;
}

const sqlite = process.getBuiltinModule("node:sqlite") as unknown as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

/** The plugin's `$1` placeholders are SQLite's `?1`. */
function positional(sql: string): string {
  return sql.replace(/\$(\d+)/g, "?$1");
}

export function openRealSqlite() {
  const raw = new sqlite.DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  const db = {
    select: async (sql: string, params: unknown[] = []) => raw.prepare(positional(sql)).all(...params),
    execute: async (sql: string, params: unknown[] = []) => {
      if (params.length === 0) {
        raw.exec(sql);
        return { rowsAffected: 0 };
      }
      return { rowsAffected: Number(raw.prepare(positional(sql)).run(...params).changes) };
    },
  };
  return { raw, db };
}

export interface TestMail {
  id: string;
  accountId?: string;
  threadId?: string;
  fromName?: string | null;
  fromAddress?: string | null;
  to?: string | null;
  subject?: string | null;
  snippet?: string | null;
  body?: string | null;
  date: number;
  isRead?: boolean;
  isStarred?: boolean;
}

/** Adds a message, with its account and thread when they are not there yet. */
export async function addTestMail(
  db: ReturnType<typeof openRealSqlite>["db"],
  mail: TestMail,
): Promise<void> {
  const accountId = mail.accountId ?? "acc1";
  const threadId = mail.threadId ?? `t-${mail.id}`;
  await db.execute("INSERT OR IGNORE INTO accounts (id, email) VALUES ($1, $2)", [accountId, `${accountId}@example.com`]);
  await db.execute("INSERT OR IGNORE INTO threads (id, account_id, subject) VALUES ($1, $2, $3)", [
    threadId,
    accountId,
    mail.subject ?? null,
  ]);
  await db.execute(
    `INSERT INTO messages (id, account_id, thread_id, from_address, from_name, to_addresses, subject, snippet, date, is_read, is_starred, body_text, body_cached)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      mail.id,
      accountId,
      threadId,
      mail.fromAddress ?? "mittente@example.com",
      mail.fromName ?? null,
      mail.to ?? "io@example.com",
      mail.subject ?? null,
      mail.snippet ?? null,
      mail.date,
      mail.isRead ? 1 : 0,
      mail.isStarred ? 1 : 0,
      mail.body ?? null,
      mail.body == null ? 0 : 1,
    ],
  );
}
