import { getDb } from "./connection";
import { deleteSetting } from "./settings";
import { encryptValue, decryptValue } from "@/utils/crypto";
import { notifyAiConfigChanged } from "@/services/ai/configEvents";
import { textMark } from "@/services/ai/mark";
import type { AiAccount, AiAccountInfo, AiAccountKind, AiAccountMeta } from "@/services/ai/types";

interface AiAccountRow {
  id: string;
  kind: string;
  label: string;
  base_url: string | null;
  secret: string | null;
  meta: string | null;
  created_at: number;
}

const COLUMNS = "id, kind, label, base_url, secret, meta, created_at";

function parseMeta(raw: string | null): AiAccountMeta {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as AiAccountMeta) : {};
  } catch {
    return {};
  }
}

async function decryptSecret(stored: string | null): Promise<string | null> {
  if (!stored) return null;
  try {
    return await decryptValue(stored);
  } catch {
    // The key file changed or the value is damaged: the account then counts
    // as having no credentials instead of sending ciphertext to a provider.
    return null;
  }
}

async function toAccount(row: AiAccountRow): Promise<AiAccount> {
  return {
    id: row.id,
    kind: row.kind as AiAccountKind,
    label: row.label,
    baseUrl: row.base_url,
    secret: await decryptSecret(row.secret),
    meta: parseMeta(row.meta),
    createdAt: row.created_at,
  };
}

/**
 * Built from the row as stored: the secret enters it only encrypted (and its
 * ciphertext is different at every save), so the mark gives nothing away.
 */
async function toInfo(row: AiAccountRow): Promise<AiAccountInfo> {
  return {
    id: row.id,
    kind: row.kind as AiAccountKind,
    label: row.label,
    baseUrl: row.base_url,
    hasSecret: (await decryptSecret(row.secret)) !== null,
    meta: parseMeta(row.meta),
    createdAt: row.created_at,
    revision: textMark(`${row.kind}\u0000${row.base_url ?? ""}\u0000${row.secret ?? ""}`),
  };
}

/** The accounts without their secrets, for screens that only list and edit them. */
export async function listAiAccountInfos(): Promise<AiAccountInfo[]> {
  const db = await getDb();
  const rows = await db.select<AiAccountRow[]>(
    `SELECT ${COLUMNS} FROM ai_accounts ORDER BY created_at ASC, id ASC`,
  );
  return Promise.all(rows.map(toInfo));
}

export async function getAiAccountInfo(id: string): Promise<AiAccountInfo | null> {
  const db = await getDb();
  const rows = await db.select<AiAccountRow[]>(
    `SELECT ${COLUMNS} FROM ai_accounts WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  return row ? toInfo(row) : null;
}

export async function listAiAccounts(): Promise<AiAccount[]> {
  const db = await getDb();
  const rows = await db.select<AiAccountRow[]>(
    `SELECT ${COLUMNS} FROM ai_accounts ORDER BY created_at ASC, id ASC`,
  );
  return Promise.all(rows.map(toAccount));
}

export async function getAiAccount(id: string): Promise<AiAccount | null> {
  const db = await getDb();
  const rows = await db.select<AiAccountRow[]>(
    `SELECT ${COLUMNS} FROM ai_accounts WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  return row ? toAccount(row) : null;
}

export interface NewAiAccount {
  /** Only for callers that need a stable id (the legacy migration). */
  id?: string;
  kind: AiAccountKind;
  label: string;
  baseUrl?: string | null;
  secret?: string | null;
  meta?: AiAccountMeta;
}

/** Inserts the account; an id that already exists is left untouched. */
export async function createAiAccount(input: NewAiAccount): Promise<AiAccount> {
  const db = await getDb();
  const account: AiAccount = {
    id: input.id ?? crypto.randomUUID(),
    kind: input.kind,
    label: input.label,
    baseUrl: input.baseUrl?.trim() || null,
    secret: input.secret || null,
    meta: input.meta ?? {},
    createdAt: Date.now(),
  };
  await db.execute(
    `INSERT OR IGNORE INTO ai_accounts (id, kind, label, base_url, secret, meta, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      account.id,
      account.kind,
      account.label,
      account.baseUrl,
      account.secret ? await encryptValue(account.secret) : null,
      JSON.stringify(account.meta),
      account.createdAt,
    ],
  );
  notifyAiConfigChanged();
  return account;
}

export interface AiAccountChanges {
  label?: string;
  baseUrl?: string | null;
  /** `null` removes the stored secret; leave it out to keep the current one. */
  secret?: string | null;
  meta?: AiAccountMeta;
}

/**
 * `quiet` saves without the "configuration changed" notice. It is for a
 * secret renewed in place (an OAuth token that rotates): the account is the
 * one it was, and nothing that reacts to the user's changes should run.
 */
export async function updateAiAccount(
  id: string,
  changes: AiAccountChanges,
  opts: { quiet?: boolean } = {},
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  if (changes.label !== undefined) set("label", changes.label);
  if (changes.baseUrl !== undefined) set("base_url", changes.baseUrl?.trim() || null);
  if (changes.secret !== undefined) set("secret", changes.secret ? await encryptValue(changes.secret) : null);
  if (changes.meta !== undefined) set("meta", JSON.stringify(changes.meta));
  if (sets.length === 0) return;

  params.push(id);
  const db = await getDb();
  await db.execute(`UPDATE ai_accounts SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
  if (!opts.quiet) notifyAiConfigChanged();
}

/** The id of the account made from an old single-provider setting. */
export function legacyAiAccountId(kind: "claude" | "openai" | "gemini" | "ollama"): string {
  return `legacy-${kind}`;
}

/** Where the key of each account made from the old settings is still kept. */
const LEGACY_KEY_SETTINGS: Record<string, string> = {
  [legacyAiAccountId("claude")]: "claude_api_key",
  [legacyAiAccountId("openai")]: "openai_api_key",
  [legacyAiAccountId("gemini")]: "gemini_api_key",
};

/**
 * Deletes the account. For an account that came from the old settings the
 * old copy of its key goes too: deleting an account takes its key off this
 * computer, and no screen shows the old settings any more.
 */
export async function deleteAiAccount(id: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM ai_accounts WHERE id = $1", [id]);
  const legacyKey = LEGACY_KEY_SETTINGS[id];
  if (legacyKey) await deleteSetting(legacyKey);
  notifyAiConfigChanged();
}
