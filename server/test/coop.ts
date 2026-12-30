// Unit tests for AGI interpreter state resets, block collision, and co-op session invariants.
// Runs without extracted game data using minimal synthetic AGI resources and mock sockets.
import type { WebSocket } from 'ws';
import { PIC_H, PIC_W } from '../../shared/agi/picture';
import type { ParsedLogic, Vocabulary } from '../../shared/agi/logic';
import type { ParsedView } from '../../shared/agi/view';
import type { ServerMessage } from '../../shared/protocol';
import { AgiInterp } from '../src/agi/interp';
import { blockCrossed, findPath, type BlockRect } from '../src/agi/pathfind';
import type { AgiResources } from '../src/agi/resources';
import { AgiSession } from '../src/agi/session';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures++;
};

function makeFakeResources(logic0: Uint8Array, messages: string[] = ['', 'Prompt:']): AgiResources {
  const vocab: Vocabulary = {
    words: new Map([['look', 10], ['open', 11], ['door', 12], ['inventory', 13], ['restart', 14]]),
    maxWordLen: 1,
  };
  const view0: ParsedView = {
    description: '',
    loops: Array.from({ length: 4 }, () => ({ cels: [{ w: 6, h: 12, trans: 0, data: new Uint8Array(6 * 12) }] })),
  };
  const lg0: ParsedLogic = { code: logic0, messages };
  return {
    vocab,
    objects: [{ name: '?', room: 0 }, { name: 'Wallet', room: 255 }],
    logic: (n: number) => (n === 0 ? lg0 : { code: new Uint8Array([0]), messages: [] }),
    view: () => view0,
    pic: () => null,
    sound: () => null,
  } as unknown as AgiResources;
}

class MockWS {
  readonly OPEN = 1;
  readyState = 1;
  sent: ServerMessage[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data) as ServerMessage); }
  asWS(): WebSocket { return this as unknown as WebSocket; }
}

// 1. AGI block() semantics: blocks prevent crossing the boundary in either direction, not freezing outside walkers.
{
  const pri = new Uint8Array(PIC_W * PIC_H).fill(4);
  const block: BlockRect = { x1: 40, y1: 80, x2: 70, y2: 110 };
  check('outside walker can move outside block', !blockCrossed(block, 10, 90, 11, 90, 6));
  check('outside walker cannot step into block', blockCrossed(block, 34, 90, 35, 90, 6));
  check('inside walker can move inside block', !blockCrossed(block, 50, 90, 51, 90, 6));
  check('inside walker cannot leave block', blockCrossed(block, 64, 90, 66, 90, 6));

  const outsidePath = findPath({ pri, w: 6, h: 12, horizon: 36, block }, { x: 10, y: 90 }, { x: 90, y: 90 });
  check('pathfinder routes around block when starting outside', outsidePath.length > 0 && outsidePath.at(-1)!.x === 90);

  const insidePath = findPath({ pri, w: 6, h: 12, horizon: 36, block }, { x: 50, y: 90 }, { x: 90, y: 90 });
  check('pathfinder stays inside block when starting inside', insidePath.length > 0 && insidePath.at(-1)!.x <= 65);
}

// 2. newRoom resets ego flags and playerControl so door/cutscene flags never leak into subsequent rooms.
{
  // logic 0: if (v0 == 0) { new.room(1); } return;
  // Simplest: just return (0) and trigger via requestRoom.
  const res = makeFakeResources(new Uint8Array([0]));
  const it = new AgiInterp(res);
  const ego = it.objs[0]!;
  ego.drawn = true;
  ego.fixedPri = true;
  ego.ignoreBlocks = true;
  ego.ignoreObjs = true;
  ego.ignoreHorizon = true;
  ego.fixLoop = true;
  ego.surface = 'land';
  ego.motion = 'move';
  ego.stepSize = 3;
  it.playerControl = false;
  it.block = { x1: 10, y1: 60, x2: 40, y2: 100 };
  it.requestRoom(15);
  const gen = it.cycle();
  while (!gen.next().done) { /* drain */ }
  check(
    'newRoom resets ego flags, motion, stepSize, block, and playerControl',
    it.vars[0] === 15 &&
      it.playerControl &&
      !ego.fixedPri &&
      !ego.ignoreBlocks &&
      !ego.ignoreObjs &&
      !ego.ignoreHorizon &&
      !ego.fixLoop &&
      ego.surface === 'any' &&
      ego.motion === 'normal' &&
      ego.stepSize === 1 &&
      it.block === null,
  );
}

// 3. snapshot/restore preserves block (so restoring clears a later room's block).
{
  const res = makeFakeResources(new Uint8Array([0]));
  const it = new AgiInterp(res);
  const snap = it.snapshot();
  it.block = { x1: 10, y1: 60, x2: 20, y2: 70 };
  it.setWalkTarget({ x: 80, y: 100 });
  it.restore(snap);
  check('restore clears stale block and walkTarget', it.block === null && it.walkTarget === null);
}

// 4. Co-op session: owner disconnect during string prompt re-broadcasts modal with new owner (no deadlock).
{
  // logic 0: get.string(s0, m1, row=0, col=0, len=10); return;
  const code = new Uint8Array([115, 0, 1, 0, 0, 10, 0]);
  const res = makeFakeResources(code);
  const session = new AgiSession('TEST', res, () => {});
  const ws1 = new MockWS();
  const ws2 = new MockWS();
  const p1 = session.join(ws1.asWS(), 'Alice') as { id: string };
  const p2 = session.join(ws2.asWS(), 'Bob') as { id: string };
  // Step enough ticks to trigger logic 0 -> string modal.
  for (let i = 0; i < 5; i++) (session as unknown as { tick(): void }).tick();
  const firstModal = ws2.sent.filter((m) => m.type === 'agi_modal').at(-1);
  check('string modal opens owned by p1', firstModal?.type === 'agi_modal' && firstModal.owner === p1.id);

  // p1 leaves while prompt is open: p2 must receive updated agi_modal with owner === p2.id!
  session.leave(p1.id);
  const reassignedModal = ws2.sent.filter((m) => m.type === 'agi_modal').at(-1);
  check('leaving owner re-broadcasts modal to new owner', reassignedModal?.type === 'agi_modal' && reassignedModal.owner === p2.id);

  // p2 can now answer the modal and close it!
  if (reassignedModal?.type === 'agi_modal') {
    session.handle(p2.id, { type: 'agi_ack', mid: reassignedModal.mid, value: 'ok' });
  }
  const closed = ws2.sent.some((m) => m.type === 'agi_modal_close');
  check('new owner can resolve reassigned prompt', closed);
  session.leave(p2.id);
}

// 5. Co-op session: claimEgo refuses unsafe teleports (across barriers, onto NPCs, during sitting/non-zero view)
//    and always syncs outgoing owner's avatar so it never stays stale at (0,0).
{
  const res = makeFakeResources(new Uint8Array([0]));
  const session = new AgiSession('TEST', res, () => {});
  const it = session.interp;
  it.pic.priority.fill(4);
  // Draw an impenetrable vertical barrier wall at x = 80 across the whole room.
  for (let y = 0; y < PIC_H; y++) it.pic.priority[y * PIC_W + 80] = 0;
  it.vars[0] = 11;
  const ego = it.objs[0]!;
  ego.drawn = true;
  ego.x = 40;
  ego.y = 120;
  // Place a solid NPC at (55, 120).
  const npc = it.objs[1]!;
  npc.animated = true;
  npc.drawn = true;
  npc.x = 55;
  npc.y = 120;

  const ws1 = new MockWS();
  const ws2 = new MockWS();
  const p1 = session.join(ws1.asWS(), 'Alice') as { id: string };
  const p2 = session.join(ws2.asWS(), 'Bob') as { id: string };
  // Simulate p2's avatar somehow being on the far side of the wall (unreachable).
  const conns = (session as unknown as { conns: Map<string, { avatar: { x: number; y: number; room: number } }> }).conns;
  conns.get(p2.id)!.avatar = { x: 110, y: 120, room: 11 };
  // Expire owner grace window so p2 can take over.
  (session as unknown as { lastOwnerAct: number }).lastOwnerAct = 0;

  session.handle(p2.id, { type: 'agi_claim' });
  check('claimEgo does not teleport Larry across a barrier wall', ego.x === 40 && ego.y === 120, `ego=(${ego.x},${ego.y})`);
  check('claimEgo syncs outgoing owner avatar to ego position', conns.get(p1.id)!.avatar.x === 40 && conns.get(p1.id)!.avatar.y === 120);

  // Non-positional command (inventory) must not teleport Larry even when avatar is reachable.
  conns.get(p1.id)!.avatar = { x: 20, y: 120, room: 11 };
  (session as unknown as { lastOwnerAct: number }).lastOwnerAct = 0;
  session.handle(p1.id, { type: 'agi_cmd', text: 'inventory' });
  check('inventory command does not teleport Larry', ego.x === 40 && ego.y === 120);

  // Disruptive command (restart) is blocked when >1 player is connected.
  ws2.sent.length = 0;
  (session as unknown as { lastOwnerAct: number }).lastOwnerAct = 0;
  session.handle(p2.id, { type: 'agi_cmd', text: 'restart' });
  check(
    'disruptive command blocked in multiplayer with notice',
    ws2.sent.some((m) => m.type === 'chat' && /disabled/i.test(m.entry.text)),
  );

  // Active owner grace window prevents immediate hijacking while driving Larry.
  (session as unknown as { owner: string; ownerSince: number; lastOwnerAct: number }).owner = p1.id;
  (session as unknown as { ownerSince: number; lastOwnerAct: number }).ownerSince = Date.now();
  (session as unknown as { lastOwnerAct: number }).lastOwnerAct = Date.now();
  session.handle(p2.id, { type: 'agi_claim' });
  check(
    'grace window protects active owner from immediate hijacking',
    (session as unknown as { owner: string }).owner === p1.id,
  );

  // Reachable swap succeeds cleanly and avoids overlapping solid NPC at (55, 120).
  conns.get(p2.id)!.avatar = { x: 55, y: 120, room: 11 };
  (session as unknown as { lastOwnerAct: number }).lastOwnerAct = 0;
  session.handle(p2.id, { type: 'agi_claim' });
  check(
    'reachable claimEgo swaps near avatar without overlapping NPC',
    (session as unknown as { owner: string }).owner === p2.id && it.isClearOfObjs(ego.x, ego.y, it.celW(ego), 0),
    `ego=(${ego.x},${ego.y})`,
  );

  session.leave(p1.id);
  session.leave(p2.id);
}

// 6. AFK owner on a keypress-only (!acceptInput) screen can be overridden by another player after timeout.
{
  const res = makeFakeResources(new Uint8Array([0]));
  const session = new AgiSession('TEST', res, () => {});
  const it = session.interp;
  it.acceptInput = false;
  const ws1 = new MockWS();
  const ws2 = new MockWS();
  const p1 = session.join(ws1.asWS(), 'Alice') as { id: string };
  const p2 = session.join(ws2.asWS(), 'Bob') as { id: string };
  (session as unknown as { lastOwnerAct: number }).lastOwnerAct = Date.now() - 10_000;
  session.handle(p2.id, { type: 'agi_key', ascii: 13, scan: 28 });
  check('non-owner can press key on !acceptInput screen when owner is AFK', it.vars[19] === 13);
  session.leave(p1.id);
  session.leave(p2.id);
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall coop checks passed');
process.exit(failures ? 1 : 0);
