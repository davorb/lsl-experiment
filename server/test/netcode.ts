// Unit & integration tests for server netcode hardening: IP extraction / XFF spoofing defense,
// schema bounds, backpressure desync recovery, agi_key anti-griefing, modal timer refresh, and legacy Session.
import type { WebSocket } from 'ws';
import type { ParsedLogic, Vocabulary } from '../../shared/agi/logic';
import type { ParsedView } from '../../shared/agi/view';
import { ClientMessageSchema, parseWith, type ServerMessage } from '../../shared/protocol';
import { getClientIp } from '../src/ip';
import type { AgiResources } from '../src/agi/resources';
import { AgiSession } from '../src/agi/session';
import { Session } from '../src/session';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures++;
};

function makeFakeResources(logic0: Uint8Array = new Uint8Array([0])): AgiResources {
  const vocab: Vocabulary = { words: new Map([['look', 10]]), maxWordLen: 1 };
  const cel = new Uint8Array(6 * 12).fill(14);
  const view0: ParsedView = {
    description: '',
    loops: Array.from({ length: 4 }, () => ({ cels: [{ w: 6, h: 12, trans: 0, data: cel }] })),
  };
  const lg0: ParsedLogic = { code: logic0, messages: { 1: 'Prompt:' } };
  return {
    vocab,
    objects: [{ id: 0, name: '?', room: 0 }],
    logic: (n: number) => (n === 0 ? lg0 : { code: new Uint8Array([0]), messages: {} }),
    view: () => view0,
    pic: () => null,
    sound: () => null,
  } as unknown as AgiResources;
}

class MockWS {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: ServerMessage[] = [];
  terminated = false;
  send(data: string, cb?: (err?: Error) => void): void {
    this.sent.push(JSON.parse(data) as ServerMessage);
    cb?.();
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
  asWS(): WebSocket {
    return this as unknown as WebSocket;
  }
}

// ---- 1. getClientIp() X-Forwarded-For spoofing protection ----
{
  const req = (remoteAddress: string, xff?: string) => ({
    socket: { remoteAddress } as { remoteAddress?: string },
    headers: xff !== undefined ? { 'x-forwarded-for': xff } : {},
  });

  // Behind 1 local reverse proxy: client sends spoofed XFF, proxy appends real IP on the right.
  check(
    'loopback proxy uses rightmost XFF IP (ignores client-spoofed leftmost IP)',
    getClientIp(req('127.0.0.1', '1.1.1.1, 203.0.113.5'), undefined) === '203.0.113.5',
  );
  check(
    'IPv4-mapped loopback normalizes and uses rightmost XFF IP',
    getClientIp(req('::ffff:127.0.0.1', '8.8.8.8, ::ffff:198.51.100.7'), undefined) === '198.51.100.7',
  );

  // Without TRUST_PROXY, Docker bridge (172.17.x.x) and LAN (192.168.x.x) MUST NOT trust spoofed XFF.
  check(
    'Docker bridge without TRUST_PROXY ignores spoofed XFF',
    getClientIp(req('::ffff:172.17.0.1', '9.9.9.9'), undefined) === '172.17.0.1',
  );
  check(
    'LAN peer without TRUST_PROXY ignores spoofed XFF',
    getClientIp(req('192.168.1.42', '9.9.9.9'), undefined) === '192.168.1.42',
  );

  // TRUST_PROXY="false" and "0" explicitly disable XFF trust even on loopback.
  check(
    'TRUST_PROXY=false disables XFF trust',
    getClientIp(req('127.0.0.1', '203.0.113.5'), 'false') === '127.0.0.1',
  );
  check(
    'TRUST_PROXY=0 disables XFF trust',
    getClientIp(req('127.0.0.1', '203.0.113.5'), '0') === '127.0.0.1',
  );

  // Explicit multi-hop TRUST_PROXY=2 selects 2nd from right.
  check(
    'TRUST_PROXY=2 picks 2nd entry from right',
    getClientIp(req('172.17.0.1', '1.1.1.1, 203.0.113.9, 172.68.1.2'), '2') === '203.0.113.9',
  );

  // Invalid / injected XFF values fall back to socket remoteAddress.
  check(
    'malformed XFF falls back to remote IP',
    getClientIp(req('127.0.0.1', 'not-an-ip; drop table'), '1') === '127.0.0.1',
  );
}

// ---- 2. Protocol schema bounds ----
{
  check('oversized hello name rejected', parseWith(ClientMessageSchema, JSON.stringify({ type: 'hello', name: 'a'.repeat(100) })) === null);
  check('oversized chat text rejected', parseWith(ClientMessageSchema, JSON.stringify({ type: 'chat', text: 'x'.repeat(500) })) === null);
  check('negative input seq rejected', parseWith(ClientMessageSchema, JSON.stringify({ type: 'input', seq: -1, x: 10, y: 10 })) === null);
  check('out-of-range input coords rejected', parseWith(ClientMessageSchema, JSON.stringify({ type: 'input', seq: 1, x: 1e9, y: 10 })) === null);
  check('valid agi_claim accepted', parseWith(ClientMessageSchema, JSON.stringify({ type: 'agi_claim' })) !== null);
}

// ---- 3. AgiSession backpressure recovery (no permanent desync / lost menus) & no duplicate pic on join ----
{
  const session = new AgiSession('TEST', makeFakeResources(), () => {});
  const it = session.interp;
  const ws1 = new MockWS();
  const ws2 = new MockWS();
  const p1 = session.join(ws1.asWS(), 'Alice') as { id: string };

  // First tick should not duplicate the initial agi_pic.
  const picsBefore = ws1.sent.filter((m) => m.type === 'agi_pic').length;
  (session as unknown as { tick(): void }).tick();
  (session as unknown as { tick(): void }).tick();
  const picsAfter = ws1.sent.filter((m) => m.type === 'agi_pic').length;
  check('first join does not double-send agi_pic on initial tick', picsBefore === 1 && picsAfter === 1, `${picsBefore}->${picsAfter}`);

  const p2 = session.join(ws2.asWS(), 'Bob') as { id: string };
  ws2.sent.length = 0;

  // Simulate transient backpressure on ws2 while a menu + state change happens.
  ws2.bufferedAmount = 512 * 1024;
  it.menus = [{ title: 'Action', items: [{ text: 'Boss Key', controller: 9, enabled: true }] }];
  it.vars[3] = 42; // score changed
  (session as unknown as { flush(): void }).flush();
  check('frame dropped during backpressure', ws2.sent.filter((m) => m.type === 'agi_frame').length === 0);

  // Now buffer drains and nothing else changes in the game.
  ws2.bufferedAmount = 0;
  (session as unknown as { tick(): void }).tick();
  const recovered = ws2.sent.filter((m) => m.type === 'agi_frame');
  const frame = recovered.at(-1);
  check(
    'slow client automatically recovers dropped frame AND menus once buffer drains',
    frame?.type === 'agi_frame' && frame.frame.score === 42 && frame.frame.menus?.length === 1,
    `frames=${recovered.length}`,
  );

  // Disruptive hotkey via agi_key (controller 9 = Boss Key) is blocked in multiplayer!
  // Bind scan 60 -> controller 9, and scan 62 -> controller 20 (non-disruptive Casino F4).
  (it as unknown as { keyMap: Map<string, number> }).keyMap.set('0:60', 9);
  (it as unknown as { keyMap: Map<string, number> }).keyMap.set('0:62', 20);
  ws1.sent.length = 0;
  session.handle(p1.id, { type: 'agi_key', ascii: 0, scan: 60 });
  const controllers = (it as unknown as { controllers: Set<number> }).controllers;
  check(
    'agi_key blocks disruptive menu hotkey (Boss Key) in multiplayer',
    !controllers.has(9) && ws1.sent.some((m) => m.type === 'chat' && /disabled/i.test(m.entry.text)),
  );
  // Reset key cooldown before testing a legitimate special key in the same millisecond.
  (session as unknown as { conns: Map<string, { lastKey: number }> }).conns.get(p1.id)!.lastKey = 0;
  session.handle(p1.id, { type: 'agi_key', ascii: 0, scan: 62 });
  check('agi_key still allows non-disruptive game hotkeys (e.g. Casino F4)', controllers.has(20));

  session.leave(p1.id);
  session.leave(p2.id);
}

// ---- 4. Modal ownership transfer refreshes openedAt timer ----
{
  // logic 0: get.string(s0, m1, row=0, col=0, len=10); return;
  const code = new Uint8Array([115, 0, 1, 0, 0, 10, 0]);
  const session = new AgiSession('TEST', makeFakeResources(code), () => {});
  const ws1 = new MockWS();
  const ws2 = new MockWS();
  const p1 = session.join(ws1.asWS(), 'Alice') as { id: string };
  const p2 = session.join(ws2.asWS(), 'Bob') as { id: string };
  for (let i = 0; i < 5; i++) (session as unknown as { tick(): void }).tick();
  const modal = (session as unknown as { modal: { openedAt: number } | null }).modal;
  check('modal opened', modal !== null);
  if (modal) {
    modal.openedAt = Date.now() - 20_000;
    const before = modal.openedAt;
    session.handle(p2.id, { type: 'agi_claim' });
    check('modal takeover refreshes openedAt for new owner', modal.openedAt > before);
  }
  session.leave(p1.id);
  session.leave(p2.id);
}

// ---- 5. Legacy Session fixes (host transfer, choice validation, hardReset flag clear) ----
{
  const session = new Session('LEGACY', () => {});
  const ws1 = new MockWS();
  const ws2 = new MockWS();
  const p1 = session.join(ws1.asWS(), 'Alice');
  const p2 = session.join(ws2.asWS(), 'Bob');
  check('legacy join succeeded', typeof p1 !== 'string' && typeof p2 !== 'string');
  if (typeof p1 !== 'string' && typeof p2 !== 'string') {
    check('initial host is p1', session.host === p1.id);

    // Unoffered choice is rejected (no result broadcast).
    ws1.sent.length = 0;
    await session.choose(p1.id, 'nonexistent', 'hack');
    check('unoffered choice ignored', ws1.sent.length === 0);

    // hardReset sends reset: true in patch so clients wipe stale flags.
    ws1.sent.length = 0;
    session.hardReset();
    const resetPatch = ws1.sent.find((m) => m.type === 'patch');
    check('hardReset broadcasts patch with reset=true', resetPatch?.type === 'patch' && resetPatch.reset === true);

    // Leaving host transfers hostId to next player.
    session.leave(p1.id);
    check('host transfers on leave', session.host === p2.id);
    session.leave(p2.id);
    check('host becomes null when room empty', session.host === null);
  }
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall netcode checks passed');
process.exit(failures ? 1 : 0);
