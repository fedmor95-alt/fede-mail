/** Names that never leave the user's own network (or, for ts.net, their own encrypted one). */
const LOCAL_SUFFIXES = [".localhost", ".local", ".lan", ".home", ".internal", ".home.arpa", ".ts.net"];

function isPrivateIpv4(host: string): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!parts) return false;
  const a = Number(parts[1]);
  const b = Number(parts[2]);
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    // Shared range used by private networks such as Tailscale.
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) {
    const ip = host.slice(1, -1);
    return ip === "::1" || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
  }
  // A name with no dot can only be a machine of the local network.
  if (!host.includes(".")) return true;
  return isPrivateIpv4(host) || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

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
