import { getDb } from "./connection";
import { encryptValue, decryptValue, isEncrypted } from "@/utils/crypto";

export async function getSetting(key: string): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>(
    "SELECT value FROM settings WHERE key = $1",
    [key],
  );
  return rows[0]?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
    [key, value],
  );
}

/** Removes a setting altogether. */
export async function deleteSetting(key: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM settings WHERE key = $1", [key]);
}

/**
 * Adds one to a per-day counter kept in a setting as "YYYY-MM-DD:N". It is a
 * single statement, so windows counting at the same time do not lose each
 * other's count. A value from another day (or an unreadable one) starts
 * again from 1.
 */
export async function bumpDayCounter(key: string, day: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO settings (key, value) VALUES ($1, $2 || ':1')
     ON CONFLICT(key) DO UPDATE SET value = $2 || ':' || (
       CASE WHEN substr(value, 1, length($2) + 1) = $2 || ':'
         THEN CAST(substr(value, length($2) + 2) AS INTEGER) + 1
         ELSE 1
       END)`,
    [key, day],
  );
}

/** The count a day counter holds for `day` (0 when it is from another day or unreadable). */
export function readDayCounter(raw: string | null, day: string): number {
  if (!raw || !raw.startsWith(`${day}:`)) return 0;
  const count = Number(raw.slice(day.length + 1));
  return Number.isInteger(count) && count > 0 ? count : 0;
}

export async function getAllSettings(): Promise<Record<string, string>> {
  const db = await getDb();
  const rows = await db.select<{ key: string; value: string }[]>(
    "SELECT key, value FROM settings",
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/**
 * Get a setting that is stored encrypted. Transparently decrypts the value.
 * Falls back to returning the raw value if decryption fails (e.g. not yet encrypted).
 */
export async function getSecureSetting(key: string): Promise<string | null> {
  const raw = await getSetting(key);
  if (!raw) return null;

  if (isEncrypted(raw)) {
    try {
      return await decryptValue(raw);
    } catch {
      // If decryption fails, the value may be plaintext (pre-encryption migration)
      return raw;
    }
  }
  return raw;
}

/**
 * Set a setting with encryption. The value is encrypted before storing.
 */
export async function setSecureSetting(key: string, value: string): Promise<void> {
  const encrypted = await encryptValue(value);
  await setSetting(key, encrypted);
}
