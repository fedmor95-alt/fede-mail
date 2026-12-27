import { isLocalHost, isThisComputer } from "@/utils/localAddress";

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * An address typed without `http://` or `https://` gets one: plain http only
 * for a server of this computer or of the local network, which seldom has a
 * certificate; https for anything out on the internet.
 */
function withScheme(typed: string): string {
  const trimmed = typed.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const url = parseUrl(`http://${trimmed}`);
  return `${url && !isLocalHost(url.hostname) ? "https" : "http"}://${trimmed}`;
}

/**
 * The address the API lives at. A bare server address (`http://localhost:11434`)
 * gets `/v1`; an address that already has a path is used as typed.
 */
export function normalizeBaseUrl(typed: string): string {
  const full = withScheme(typed);
  const path = full.replace(/^https?:\/\/[^/]+/i, "");
  return path === "" ? `${full}/v1` : full;
}

/** Whether what is sent to this address crosses the internet in clear text. */
export function isUnprotectedAddress(typed: string): boolean {
  if (!typed.trim()) return false;
  const url = parseUrl(withScheme(typed));
  return url !== null && url.protocol === "http:" && !isLocalHost(url.hostname);
}

/** Whether this address is a server running on this very computer. */
export function isOnThisComputer(typed: string): boolean {
  const url = parseUrl(withScheme(typed));
  return url !== null && isThisComputer(url.hostname);
}

/** Scheme, host and port the address stands for, or null when it is not an address. */
export function addressOrigin(typed: string): string | null {
  return typed.trim() ? (parseUrl(withScheme(typed))?.origin ?? null) : null;
}
