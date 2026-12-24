import type { AiAccount, AiAccountMeta } from "../types";

/**
 * What is kept, encrypted, in the `secret` of a `chatgpt` account: the tokens
 * of one sign-in and what is needed to renew them. Nothing of it is stored
 * anywhere else.
 */
export interface ChatGptCredentials {
  version: 1;
  /** The client id OpenAI issued for this registration (never `dynamic_agent_client`). */
  clientId: string;
  /** The `sub` of the validated ID token. */
  subject: string;
  accessToken: string;
  /** Missing when the sign-in did not grant `offline_access`: the account then lasts one hour. */
  refreshToken: string | null;
  /** Kept to tell OpenAI which account a later sign-in is for (`id_token_hint`). */
  idToken: string | null;
  tokenType: string;
  scopes: string[];
  /** When the access token stops working, in milliseconds since the epoch. */
  expiresAt: number;
  /** When this token set was received, in milliseconds since the epoch. */
  savedAt: number;
}

/**
 * The registration of a `chatgpt` account, kept in its `meta` under
 * `chatgpt`: who signed in and with which issued client. It holds no token,
 * and it stays when the account is disconnected, so the next sign-in reuses
 * the same client instead of registering another one.
 */
export interface ChatGptRegistration {
  clientId: string;
  subject: string;
  issuer: string;
  email: string | null;
  name: string | null;
  /** The "you are using your ChatGPT plan" notice was dismissed. */
  welcomed?: boolean;
  /** The last sign-in came back without the plan permission: ask for consent again. */
  needsConsent?: boolean;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** The credentials in a stored secret, or null when it is missing or not a usable token set. */
export function parseCredentials(secret: string | null | undefined): ChatGptCredentials | null {
  if (!secret) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(secret);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;

  const clientId = text(value.clientId);
  const subject = text(value.subject);
  const accessToken = text(value.accessToken);
  if (!clientId || !subject || !accessToken) return null;

  const expiresAt = typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : 0;
  return {
    version: 1,
    clientId,
    subject,
    accessToken,
    refreshToken: text(value.refreshToken),
    idToken: text(value.idToken),
    tokenType: text(value.tokenType) ?? "Bearer",
    scopes: Array.isArray(value.scopes) ? value.scopes.filter((s): s is string => typeof s === "string") : [],
    expiresAt,
    savedAt: typeof value.savedAt === "number" && Number.isFinite(value.savedAt) ? value.savedAt : 0,
  };
}

export function serializeCredentials(credentials: ChatGptCredentials): string {
  return JSON.stringify(credentials);
}

/** The registration saved in an account's meta, or null when it never completed a sign-in. */
export function readRegistration(meta: AiAccountMeta | null | undefined): ChatGptRegistration | null {
  const raw = meta?.chatgpt;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const clientId = text(value.clientId);
  const subject = text(value.subject);
  if (!clientId || !subject) return null;
  return {
    clientId,
    subject,
    issuer: text(value.issuer) ?? "",
    email: text(value.email),
    name: text(value.name),
    ...(value.welcomed === true ? { welcomed: true } : {}),
    ...(value.needsConsent === true ? { needsConsent: true } : {}),
  };
}

/** The account's meta with its registration replaced; other keys are kept. */
export function withRegistration(meta: AiAccountMeta, registration: ChatGptRegistration): AiAccountMeta {
  return { ...meta, chatgpt: registration };
}

/**
 * What tells one sign-in of a `chatgpt` account from another, for code that
 * watches for configuration changes. The tokens are left out on purpose:
 * they are renewed about every hour, and a renewal is not a change the user
 * made (it must not, for one, end the pause of an account that ran out of
 * usage).
 */
export function chatGptCredentialMark(account: Pick<AiAccount, "secret">): string | null {
  const credentials = parseCredentials(account.secret);
  return credentials ? `${credentials.clientId}\u0000${credentials.subject}` : null;
}
