/** Names that never leave the user's own network (or, for ts.net, their own encrypted one). */
const LOCAL_SUFFIXES = [".localhost", ".local", ".lan", ".home", ".internal", ".home.arpa", ".ts.net"];

function isPrivateIpv4(host: string): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!parts) return false;
  const a = Number(parts[1]);
  const b = Number(parts[2]);
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    // Shared range used by private networks such as Tailscale.
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** An IPv4 address written inside an IPv6 one, as URL parsing leaves it ("::ffff:7f00:1"). */
function mappedIpv4(ip: string): string | null {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (!match) return null;
  const high = parseInt(match[1] ?? "0", 16);
  const low = parseInt(match[2] ?? "0", 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

/**
 * Whether a host (as `URL.hostname` gives it) is this computer or a machine
 * of the user's own network.
 */
export function isLocalHost(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host.startsWith("[")) {
    const ip = host.slice(1, -1);
    if (ip === "::" || ip === "::1") return true;
    const inner = mappedIpv4(ip);
    if (inner) return isPrivateIpv4(inner);
    return /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
  }
  // A name with no dot can only be a machine of the local network.
  if (!host.includes(".")) return true;
  return isPrivateIpv4(host) || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Whether a host is this very computer. */
export function isThisComputer(hostname: string): boolean {
  const host = bareHost(hostname);
  return (
    host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "0.0.0.0" || /^127(\.\d+){3}$/.test(host)
  );
}
