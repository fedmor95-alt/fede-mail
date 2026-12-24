import type { AiAccount, AiAccountInfo, AiAccountMeta } from "../types";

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
  /**
   * Before this moment (milliseconds since the epoch) the token endpoint does
   * not expect a refresh, when its answer said so (`earliest_refresh_at`).
   */
  earliestRefreshAt?: number;
}

/**
 * What stays in the `secret` when a session ended by itself (the refresh
 * token expired or was revoked elsewhere): who the account is, with the ID
 * token of its last sign-in, to tell OpenAI which account the next sign-in
 * is for. It holds nothing that gives access to anything.
 */
export interface ChatGptRetainedIdentity {
  clientId: string;
  subject: string;
  idToken: string;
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
  /**
   * The session ended by itself: the secret holds no token any more, only
   * the retained identity (see ChatGptRetainedIdentity). Removed by the next sign-in.
   */
  signedOut?: boolean;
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
    ...(typeof value.earliestRefreshAt === "number" && Number.isFinite(value.earliestRefreshAt)
      ? { earliestRefreshAt: value.earliestRefreshAt }
      : {}),
  };
}

/**
 * Who a stored secret belongs to and the ID token of its last sign-in: read
 * from a token set, or from what was kept of one when its session ended.
 * Null when there is no ID token to give as a hint.
 */
export function parseRetainedIdentity(secret: string | null | undefined): ChatGptRetainedIdentity | null {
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
  const idToken = text(value.idToken);
  return clientId && subject && idToken ? { clientId, subject, idToken } : null;
}

/** The secret of an account whose session ended: no access token, no refresh token. */
export function serializeRetainedIdentity(identity: ChatGptRetainedIdentity): string {
  return JSON.stringify({
    version: 1,
    clientId: identity.clientId,
    subject: identity.subject,
    idToken: identity.idToken,
  });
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
    ...(value.signedOut === true ? { signedOut: true } : {}),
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

/**
 * Whether the account holds a sign-in it can work with, told without its
 * secret (the settings page never has it): a completed registration, a
 * secret, and no note that the session ended.
 */
export function isChatGptConnected(account: Pick<AiAccountInfo, "hasSecret" | "meta"> | null | undefined): boolean {
  if (!account?.hasSecret) return false;
  const registration = readRegistration(account.meta);
  return registration !== null && !registration.signedOut;
}
