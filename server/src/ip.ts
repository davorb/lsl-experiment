import type http from 'node:http';

const IP_CHARS_RE = /^[0-9a-fA-F:.]{2,64}$/;

export function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function isLoopback(ip: string): boolean {
  const clean = normalizeIp(ip);
  return clean === '::1' || clean.startsWith('127.');
}

function parseTrustProxyHops(raw: string | undefined, remote: string): number {
  if (raw !== undefined) {
    const v = raw.trim().toLowerCase();
    if (!v || v === '0' || v === 'false' || v === 'no' || v === 'off') return 0;
    if (v === 'true' || v === 'yes' || v === 'on') return 1;
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n) && n > 0) return Math.min(n, 10);
    return 0;
  }
  // Without explicit TRUST_PROXY, only trust proxy headers arriving over local loopback (e.g. local nginx/Caddy/Vite).
  return isLoopback(remote) ? 1 : 0;
}

/**
 * Determine the client IP safely. Reverse proxies append the real client IP to the right of X-Forwarded-For;
 * reading the rightmost Nth hop (never index 0) prevents clients from spoofing arbitrary IPs to bypass limits.
 */
export function getClientIp(
  req: Pick<http.IncomingMessage, 'socket' | 'headers'>,
  trustProxyEnv = process.env.TRUST_PROXY,
): string {
  const remote = normalizeIp(req.socket?.remoteAddress ?? 'unknown');
  const hops = parseTrustProxyHops(trustProxyEnv, remote);
  if (hops > 0) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff.join(',') : xff;
    if (raw) {
      const parts = raw
        .split(',')
        .map((s) => normalizeIp(s))
        .filter(Boolean);
      if (parts.length > 0) {
        const idx = Math.max(0, parts.length - hops);
        const candidate = parts[idx]!;
        if (IP_CHARS_RE.test(candidate)) return candidate;
      }
    }
  }
  return remote;
}
