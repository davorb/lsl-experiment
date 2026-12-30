import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { ClientMessageSchema, MAX_PLAYERS, parseWith, type ServerMessage } from '../../shared/protocol';
import { CONTENT_DIR, ROOT } from './content';
import { getClientIp } from './ip';
import { Registry } from './session';

const PORT = Number(process.env.PORT ?? 8787);
const DIST = path.join(ROOT, 'client', 'dist');
const MAX_CONNS_PER_IP = Math.max(1, Number(process.env.MAX_CONNS_PER_IP ?? 4) || 4);
const MAX_TOTAL_CONNS = Math.max(MAX_PLAYERS * 2, Number(process.env.MAX_TOTAL_CONNS ?? 64) || 64);
const HELLO_TIMEOUT_MS = 10_000;
const RATE_LIMIT_PER_SEC = 40;
const RATE_LIMIT_BURST = 80;
const RATE_LIMIT_KILL_DROPS = 120;

const BASE_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
};

const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.json', '.svg', '.bin', '.map']);
// Never SPA-fallback missing asset or content requests to index.html.
const ASSET_NO_FALLBACK = /^\/(assets|content)\/|\.(png|jpe?g|ico|webp|svg|wasm|bin|js|css|map|json)$/i;
// Only these parts of content/ are served; scripts stay server-side.
const CONTENT_PUBLIC = /^\/(index\.json|(rooms|backgrounds|sprites|masks)\/[\w./-]+|agi\/(pic|snd|view)\/\d+\.bin)$/;

async function serveFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rootDir: string,
  relPath: string,
  cacheControl: string,
): Promise<boolean> {
  const resolvedRoot = path.resolve(rootDir);
  const file = path.resolve(resolvedRoot, relPath.replace(/^\/+/, ''));
  if (file !== resolvedRoot && !file.startsWith(resolvedRoot + path.sep)) return false;

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  const ext = path.extname(file).toLowerCase();
  const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
  const useGzip = COMPRESSIBLE.has(ext) && stat.size > 1024 && /\bgzip\b/i.test(acceptEncoding);

  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': cacheControl,
  };
  if (useGzip) {
    headers['content-encoding'] = 'gzip';
    headers['vary'] = 'Accept-Encoding';
  } else {
    headers['content-length'] = String(stat.size);
  }

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }

  const stream = fs.createReadStream(file);
  let gz: zlib.Gzip | null = null;
  const onError = () => {
    stream.destroy();
    gz?.destroy();
    if (!res.headersSent) {
      res.writeHead(500, { ...BASE_HEADERS, 'content-type': 'text/plain' }).end('Internal Server Error');
    } else {
      res.destroy();
    }
  };
  stream.on('error', onError);
  res.on('close', () => {
    stream.destroy();
    gz?.destroy();
  });

  if (useGzip) {
    gz = zlib.createGzip();
    gz.on('error', onError);
    stream.pipe(gz).pipe(res);
  } else {
    stream.pipe(res);
  }
  return true;
}

const registry = new Registry();

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...BASE_HEADERS, allow: 'GET, HEAD', 'content-type': 'text/plain' }).end('Method Not Allowed');
    return;
  }

  let p: string;
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    p = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { ...BASE_HEADERS, 'content-type': 'text/plain' }).end('Bad Request');
    return;
  }

  if (p.includes('..') || p.includes('\0')) {
    res.writeHead(400, { ...BASE_HEADERS, 'content-type': 'text/plain' }).end('Bad Request');
    return;
  }

  if (p === '/healthz') {
    const status = registry.status();
    const body = JSON.stringify({
      ok: true,
      mode: status.mode,
      players: status.players,
      uptime: Math.floor(process.uptime()),
    });
    res.writeHead(200, {
      ...BASE_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(body)),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  if (p.startsWith('/content/')) {
    const sub = p.slice('/content'.length);
    const cacheControl = sub.startsWith('/agi/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (CONTENT_PUBLIC.test(sub) && (await serveFile(req, res, CONTENT_DIR, sub, cacheControl))) return;
    res.writeHead(404, { ...BASE_HEADERS, 'content-type': 'text/plain' }).end('not found');
    return;
  }

  const target = p === '/' ? '/index.html' : p;
  const cacheControl = target.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  if (await serveFile(req, res, DIST, target, cacheControl)) return;

  if (!ASSET_NO_FALLBACK.test(p) && (await serveFile(req, res, DIST, '/index.html', 'no-cache'))) return;

  const message = ASSET_NO_FALLBACK.test(p)
    ? 'not found'
    : 'Client not built. Run `npm run dev` (Vite) or `npm run build`.';
  res.writeHead(404, { ...BASE_HEADERS, 'content-type': 'text/plain' }).end(message);
}

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((err) => {
    console.error('[http] request error:', err);
    if (!res.headersSent) {
      res.writeHead(500, { ...BASE_HEADERS, 'content-type': 'text/plain' }).end('Internal Server Error');
    } else {
      res.destroy();
    }
  });
});

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 16 * 1024,
  perMessageDeflate: { threshold: 512 },
});
const alive = new WeakSet<WebSocket>();
const connsByIp = new Map<string, number>();
let totalConns = 0;

// Evict half-open / backgrounded sockets so dropped clients don't eat player slots or hold Larry.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.has(ws)) { ws.terminate(); continue; }
    if (ws.readyState !== ws.OPEN) { ws.terminate(); continue; }
    alive.delete(ws);
    try {
      ws.ping(undefined, undefined, (err) => { if (err) ws.terminate(); });
    } catch {
      ws.terminate();
    }
  }
}, 30_000);
heartbeat.unref();

function reply(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(msg), (err) => { if (err) ws.terminate(); });
  } catch {
    ws.terminate();
  }
}

function rejectAndClose(ws: WebSocket, message: string, reason: string): void {
  reply(ws, { type: 'error', message });
  try {
    ws.close(1008, reason);
  } catch {
    ws.terminate();
  }
  // Ensure unresponsive peers that ignore the Close frame are still evicted promptly.
  const kill = setTimeout(() => {
    if (ws.readyState !== ws.CLOSED) ws.terminate();
  }, 2_000);
  kill.unref();
}

wss.on('error', (err) => {
  console.error('[ws] server error:', err);
});

server.on('error', (err) => {
  console.error('[http] server error:', err);
});

wss.on('connection', (ws, req) => {
  let session: ReturnType<Registry['global']> = null;
  let playerId: string | null = null;
  let closed = false;
  let counted = false;
  let helloTimer: NodeJS.Timeout | null = null;
  const ip = getClientIp(req);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
    if (counted) {
      counted = false;
      totalConns = Math.max(0, totalConns - 1);
      const left = (connsByIp.get(ip) ?? 1) - 1;
      if (left <= 0) connsByIp.delete(ip);
      else connsByIp.set(ip, left);
    }
    if (session && playerId) session.leave(playerId);
  };

  // Attach error/close handlers immediately so rejected sockets can never emit an uncaught 'error'.
  ws.on('close', cleanup);
  ws.on('error', () => {
    cleanup();
    ws.terminate();
  });

  if (shuttingDown || totalConns >= MAX_TOTAL_CONNS) {
    rejectAndClose(ws, 'Server is busy. Try again shortly.', 'Server busy');
    return;
  }

  const currentIpConns = connsByIp.get(ip) ?? 0;
  if (currentIpConns >= MAX_CONNS_PER_IP) {
    rejectAndClose(ws, 'Too many connections from your IP.', 'Too many connections');
    return;
  }
  totalConns++;
  connsByIp.set(ip, currentIpConns + 1);
  counted = true;

  alive.add(ws);
  ws.on('pong', () => alive.add(ws));

  // Token bucket rate limiter per socket (runs before binary check, JSON.parse, and Zod).
  let tokens = RATE_LIMIT_BURST;
  let lastRefill = Date.now();
  let floodDrops = 0;

  // Terminate sockets that never complete `hello` so zombie connections cannot pile up.
  helloTimer = setTimeout(() => {
    if (!session) ws.terminate();
  }, HELLO_TIMEOUT_MS);
  helloTimer.unref();

  ws.on('message', (data, isBinary) => {
    const now = Date.now();
    const elapsedSec = Math.max(0, (now - lastRefill) / 1000);
    lastRefill = now;
    tokens = Math.min(RATE_LIMIT_BURST, tokens + elapsedSec * RATE_LIMIT_PER_SEC);
    if (tokens < 1) {
      floodDrops++;
      if (floodDrops >= RATE_LIMIT_KILL_DROPS) {
        if (floodDrops === RATE_LIMIT_KILL_DROPS) {
          rejectAndClose(ws, 'Rate limit exceeded.', 'Rate limit exceeded');
        } else if (floodDrops >= RATE_LIMIT_KILL_DROPS + 20) {
          ws.terminate();
        }
      }
      return;
    }
    tokens -= 1;
    if (floodDrops > 0) floodDrops = Math.max(0, floodDrops - 1);
    alive.add(ws);
    if (isBinary) return;

    const msg = parseWith(ClientMessageSchema, data.toString());
    if (!msg) return; // unknown fields / bad shape: drop, never crash

    if (msg.type === 'hello') {
      if (session) return;
      const s = registry.global();
      if (!s) {
        rejectAndClose(ws, 'Server is not ready.', 'Server not ready');
        return;
      }
      const joined = s.join(ws, msg.name);
      if (typeof joined === 'string') {
        rejectAndClose(ws, joined, joined.slice(0, 64));
        return;
      }
      if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
      session = s;
      playerId = joined.id;
      return;
    }
    if (!session || !playerId) return;
    session.handle(playerId, msg);
  });
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, shutting down cleanly...`);
  clearInterval(heartbeat);
  registry.active()?.announce('Server is restarting — reconnecting shortly.');
  for (const ws of wss.clients) {
    try { ws.close(1001, 'Server shutting down'); } catch { ws.terminate(); }
  }
  const forceExit = setTimeout(() => process.exit(0), 5_000);
  forceExit.unref();
  wss.close(() => {
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
    server.closeIdleConnections?.();
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, () => console.log(`[server] http+ws on :${PORT}  (content: ${CONTENT_DIR})`));
