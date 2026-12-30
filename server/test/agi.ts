// Comprehensive synthetic unit & integration tests for AGI decoders, parser, VM fidelity,
// pooled Octile A* pathfinding, and multiplayer co-op protections (runs with zero copyrighted data).
import type { WebSocket } from 'ws';
import {
  PIC_H,
  PIC_W,
  PicBuffers,
  decodePicBuffers,
  drawPicture,
  encodePicBuffers,
  inheritedPriority,
  priorityFromY,
  priorityStartY,
} from '../../shared/agi/picture';
import { ACTION_ARGC, TEST_ARGC, type ParsedLogic, type Vocabulary } from '../../shared/agi/logic';
import { parseView, type ParsedView } from '../../shared/agi/view';
import { actorPriority, type ServerMessage } from '../../shared/protocol';
import { AgiInterp } from '../src/agi/interp';
import { parseLine } from '../src/agi/parser';
import { blockCrossed, findPath, nearestWalkable, type BlockRect } from '../src/agi/pathfind';
import type { AgiResources } from '../src/agi/resources';
import { AgiSession } from '../src/agi/session';
import { Registry } from '../src/session';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures++;
};

function makeResources(
  logic0: Uint8Array,
  opts?: {
    messages?: Record<number, string>;
    words?: [string, number][];
    view?: ParsedView;
    objects?: { id: number; name: string; room: number }[];
  },
): AgiResources {
  const words = new Map<string, number>(
    opts?.words ?? [
      ['the', 0],
      ['at', 0],
      ['look', 10],
      ['open', 11],
      ['door', 12],
      ['unlock', 13],
      ['bartender', 14],
      ['leftys', 15],
      ['pick', 16],
      ['up', 17],
      ['inventory', 18],
      ['restart', 19],
      ['quit', 20],
    ],
  );
  const vocab: Vocabulary = { words, maxWordLen: 2 };
  const defaultCel = new Uint8Array(6 * 12).fill(14);
  const view0: ParsedView = opts?.view ?? {
    description: 'Test view',
    loops: Array.from({ length: 4 }, () => ({
      cels: [
        { w: 6, h: 12, trans: 0, data: defaultCel },
        { w: 6, h: 12, trans: 0, data: defaultCel },
        { w: 6, h: 12, trans: 0, data: defaultCel },
      ],
    })),
  };
  const lg0: ParsedLogic = { code: logic0, messages: opts?.messages ?? { 1: 'Hello!', 2: 'Banner text' } };
  return {
    vocab,
    objects: opts?.objects ?? [
      { id: 0, name: '?', room: 0 },
      { id: 1, name: 'Wallet', room: 255 },
      { id: 2, name: 'Ring', room: 11 },
    ],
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
  send(data: string): void {
    this.sent.push(JSON.parse(data) as ServerMessage);
  }
  terminate(): void {
    this.readyState = 3;
  }
  asWS(): WebSocket {
    return this as unknown as WebSocket;
  }
}

function drain(it: AgiInterp): { kind: string; text?: string }[] {
  const yielded: { kind: string; text?: string }[] = [];
  const g = it.cycle();
  for (;;) {
    const r = g.next();
    if (r.done) break;
    if (r.value && typeof r.value === 'object' && 'kind' in r.value) {
      yielded.push(r.value as { kind: string; text?: string });
    }
  }
  return yielded;
}

// ---- 1. Shared Picture Decoder, Brush Geometry, Inherited Priority & Codec ----
{
  // Round-trip + compression ratio on a realistic EGA room.
  const buf = new PicBuffers();
  // Draw a colored rectangle + diagonal + priority band + brush.
  const stream = new Uint8Array([
    0xf0, 1, // vis col = 1 (blue)
    0xf2, 8, // pri col = 8
    0xf6, 10, 10, 50, 10, 50, 50, 10, 50, 10, 10, // box
    0xf8, 25, 25, // fill interior
    // Zero-vertex 0xf6 immediately followed by 0xf0 color change (must NOT swallow 0xf0!)
    0xf6, 0xf0, 12, 0xf2, 10,
    0xf6, 60, 60, 60, 60, // single pixel at (60, 60) with col 12, pri 10
    // Brush: solid circle size=2 at (100, 100) -> width 3 (x=99..101), height 5 (y=98..102)
    0xf9, 2,
    0xfa, 100, 100,
    0xff,
  ]);
  drawPicture(stream, buf);
  check('0xf6 zero-vertex does not swallow next opcode', buf.visual[60 * PIC_W + 60] === 12 && buf.priority[60 * PIC_W + 60] === 10);
  check(
    '2:1 brush size=2 has exact 3px AGI width (not 5px)',
    buf.visual[100 * PIC_W + 99] === 12 &&
      buf.visual[100 * PIC_W + 101] === 12 &&
      buf.visual[100 * PIC_W + 98] === 15 &&
      buf.visual[100 * PIC_W + 102] === 15,
  );

  // Inherited priority scans downward past control pixels (0..3).
  buf.priority[70 * PIC_W + 80] = 0; // control wall
  buf.priority[71 * PIC_W + 80] = 1; // conditional barrier
  buf.priority[72 * PIC_W + 80] = 11; // foreground object below
  check('inheritedPriority scans downward through control pixels', inheritedPriority(buf.priority, 80, 70) === 11);

  // Unified priority formula matches across shared/agi/picture and shared/protocol.
  check(
    'priorityFromY matches actorPriority and priorityStartY',
    priorityFromY(46) === 4 &&
      priorityFromY(47) === 5 &&
      priorityFromY(131) === 12 &&
      actorPriority(131) === 12 &&
      priorityStartY(12) === 131,
  );

  // PackBits + nibble codec round-trip and compression ratio.
  const packed = encodePicBuffers(buf.visual, buf.priority);
  const decoded = decodePicBuffers(packed);
  let exact = true;
  for (let i = 0; i < buf.visual.length; i++) {
    if (decoded.visual[i] !== buf.visual[i] || decoded.priority[i] !== buf.priority[i]) {
      exact = false;
      break;
    }
  }
  check('encodePicBuffers/decodePicBuffers exact round-trip', exact);
  check('encodePicBuffers achieves >10x compression vs raw 53760B', packed.length < 5376, `packed=${packed.length}B`);

  // Shared decoder bounds safety.
  check('parseView safely rejects truncated input', parseView(new Uint8Array([0, 0, 4, 0, 0, 10, 0])) === null);
  check('ACTION_ARGC and TEST_ARGC exported from shared/agi/logic', ACTION_ARGC.length === 170 && TEST_ARGC.length === 19);
}

// ---- 2. Parser (%wN alignment, apostrophes/hyphens, 1-edit typo recovery) ----
{
  const res = makeResources(new Uint8Array([0]));
  const p1 = parseLine('qwertyuiop', res.vocab);
  check('unknown word at position 1 populates texts[0] for %w1', p1.unknown === 1 && p1.texts[0] === 'qwertyuiop');

  const p2 = parseLine('look at the qwertyuiop', res.vocab);
  check(
    'filler words (id=0) do not shift %wN index on unknown word',
    p2.unknown === 2 && p2.texts[0] === 'look' && p2.texts[1] === 'qwertyuiop',
    `unknown=${p2.unknown} texts=${JSON.stringify(p2.texts)}`,
  );

  const p3 = parseLine("look at lefty's", res.vocab);
  check("apostrophe stripped so lefty's resolves", p3.unknown === 0 && p3.ids.includes(15));

  const p4 = parseLine('pick-up', res.vocab);
  check('hyphen split so pick-up resolves both tokens', p4.unknown === 0 && p4.ids[0] === 16 && p4.ids[1] === 17);

  const p5 = parseLine('look bartnder', res.vocab);
  check(
    '1-edit typo recovery maps bartnder -> bartender',
    p5.unknown === 0 && p5.ids[1] === 14 && p5.corrections.length === 1 && p5.corrections[0]![1] === 'bartender',
  );
}

// ---- 3. AGI VM Fidelity Fixes ----
{
  // 3A. evalConds OR short-circuiting does NOT evaluate said() and corrupt flags[4].
  // if (isset(50) && (said(11, 12) || said(13, 12))) { assignn(100, 1); }
  // if (said(11, 12)) { assignn(100, 2); }
  // return;
  const code = new Uint8Array([
    0xff,
      7, 50, // isset(50) -> false
      0xfc,
        14, 2, 11, 0, 12, 0, // said(open, door)
        14, 2, 13, 0, 12, 0, // said(unlock, door)
      0xfc,
    0xff,
    3, 0, // body size = 3
    3, 100, 1, // assignn(100, 1)
    0xff,
      14, 2, 11, 0, 12, 0, // said(open, door)
    0xff,
    3, 0, // body size = 3
    3, 100, 2, // assignn(100, 2)
    0,
  ]);
  const it = new AgiInterp(makeResources(code));
  it.enterCommand('open door');
  drain(it);
  check('evalConds OR short-circuit preserves said() for fallback branch', it.vars[100] === 2, `v100=${it.vars[100]}`);
}

{
  // 3B. end.of.loop(ego, f60) completes while ego stands still (dir=0, motion=normal).
  const it = new AgiInterp(makeResources(new Uint8Array([0])));
  const ego = it.objs[0]!;
  ego.drawn = true;
  ego.animated = true;
  ego.dir = 0;
  ego.motion = 'normal';
  ego.cel = 0;
  ego.cycling = true;
  ego.cycleType = 'endofloop';
  ego.cycleFlag = 60;
  for (let i = 0; i < 6; i++) drain(it);
  check('end.of.loop(ego) completes while standing still', it.flags[60] === 1 && !ego.cycling);

  // 1-cel loop also triggers cycleFlag instead of deadlocking.
  const oneCelView: ParsedView = {
    description: '',
    loops: [{ cels: [{ w: 4, h: 4, trans: 0, data: new Uint8Array(16).fill(14) }] }],
  };
  const it1 = new AgiInterp(makeResources(new Uint8Array([0]), { view: oneCelView }));
  const e1 = it1.objs[0]!;
  e1.drawn = true;
  e1.animated = true;
  e1.cycling = true;
  e1.cycleType = 'endofloop';
  e1.cycleFlag = 61;
  drain(it1);
  check('1-cel end.of.loop sets cycleFlag without deadlocking', it1.flags[61] === 1 && !e1.cycling);
}

{
  // 3C. add.to.pic: pri=0 resolves from Y, preserves control lines, paints control box, persists on restore.
  // add.to.pic(view=0, loop=0, cel=0, x=40, y=100, pri=0, margin=0); return;
  const code = new Uint8Array([122, 0, 0, 0, 40, 100, 0, 0, 0]);
  const it = new AgiInterp(makeResources(code));
  // Pre-place a signal trigger line (pri=2) at (42, 92) inside the cel area (y=89..100) and above the margin box (95..100).
  it.pic.priority[92 * PIC_W + 42] = 2;
  drain(it);
  const effPri = priorityFromY(100);
  check('add.to.pic pri=0 draws visible pixels', it.pic.visual[96 * PIC_W + 42] === 14);
  check('add.to.pic pri=0 writes resolved priority', it.pic.priority[96 * PIC_W + 42] === effPri);
  check('add.to.pic preserves existing control pixels (0..3)', it.pic.priority[92 * PIC_W + 42] === 2);
  // Margin box spans bottom row y=100 up to priorityStartY(effPri) (multiple rows, not just 1px!).
  const topRow = Math.max(100 - 12 + 1, priorityStartY(effPri));
  check(
    'add.to.pic margin<4 paints full multi-row control box',
    topRow < 100 && it.pic.priority[100 * PIC_W + 40] === 0 && it.pic.priority[topRow * PIC_W + 40] === 0,
  );
  const snap = it.snapshot();
  it.pic.clear();
  it.restore(snap);
  check('restore preserves add.to.pic margin control box', it.pic.priority[100 * PIC_W + 40] === 0 && it.pic.priority[topRow * PIC_W + 40] === 0);
}

{
  // 3D. follow.ego reaches solid ego and exits follow mode.
  const it = new AgiInterp(makeResources(new Uint8Array([0])));
  const ego = it.objs[0]!;
  ego.drawn = true;
  ego.animated = true;
  ego.x = 60;
  ego.y = 100;
  const npc = it.objs[1]!;
  npc.drawn = true;
  npc.animated = true;
  npc.x = 50;
  npc.y = 100;
  npc.motion = 'follow';
  npc.targetStep = 2;
  npc.targetFlag = 70;
  for (let i = 0; i < 20 && !it.flags[70]; i++) drain(it);
  check('follow.ego reaches solid ego, sets flag, and exits follow mode', it.flags[70] === 1 && npc.motion === 'normal');
}

{
  // 3E. stepSize >= 2 click-to-walk completes smoothly without stalling after 1 step.
  const it = new AgiInterp(makeResources(new Uint8Array([0])));
  const ego = it.objs[0]!;
  ego.drawn = true;
  ego.animated = true;
  ego.x = 20;
  ego.y = 100;
  ego.stepSize = 2;
  it.setWalkTarget({ x: 40, y: 100 });
  for (let i = 0; i < 25; i++) drain(it);
  // setWalkTarget aims sprite center (w=6 -> left edge target x = 40 - 3 = 37).
  check('stepSize=2 click-to-walk reaches target cleanly', Math.abs(ego.x - 37) <= 2 && ego.y === 100, `ego=(${ego.x},${ego.y})`);
}

{
  // 3F. word.to.string, compare.strings, distance (centers), non-blocking print + close.window, multiplayer guard.
  // word.to.string(0, 2); distance(0, 1, 101); return;
  const code = new Uint8Array([116, 0, 2, 69, 0, 1, 101, 0]);
  const it = new AgiInterp(makeResources(code));
  it.objs[0]!.drawn = true;
  it.objs[0]!.x = 40;
  it.objs[0]!.y = 100;
  it.objs[1]!.drawn = true;
  it.objs[1]!.x = 46;
  it.objs[1]!.y = 100;
  it.enterCommand('open door');
  drain(it);
  check('word.to.string(0, 2) stores 2nd word in strings[0]', it.strings[0] === 'door', `s0=${JSON.stringify(it.strings[0])}`);
  check('distance uses horizontal centers', it.vars[101] === 6, `d=${it.vars[101]}`);

  // compare.strings ignores case, spaces, and punctuation.
  // if (compare.strings(0, 1)) { assignn(102, 1); } return;
  const cmpCode = new Uint8Array([0xff, 15, 0, 1, 0xff, 3, 0, 3, 102, 1, 0]);
  const itCmp = new AgiInterp(makeResources(cmpCode));
  itCmp.strings[0] = '555-6969!';
  itCmp.strings[1] = ' 555 6969 ';
  drain(itCmp);
  check('compare.strings strips spaces and punctuation', itCmp.vars[102] === 1);

  // Non-blocking print (flags[15] = 1) + close.window (169).
  // set(15); print(2); return;
  const nbCode = new Uint8Array([12, 15, 101, 2, 0]);
  const itNb = new AgiInterp(makeResources(nbCode));
  const modals = drain(itNb).filter((m) => m.kind === 'print');
  check('flags[15] print is non-blocking and renders to texts', modals.length === 0 && itNb.texts.some((t) => t.text.includes('Banner text')));

  // Multiplayer VM guard blocks restart.game (128).
  const rstCode = new Uint8Array([128, 0]);
  const itMp = new AgiInterp(makeResources(rstCode));
  itMp.isMultiplayer = true;
  itMp.vars[0] = 11;
  drain(itMp);
  check('isMultiplayer VM guard blocks restart.game and records notice', itMp.vars[0] === 11 && itMp.notices.length > 0);
}

// ---- 4. Pooled Octile A* Pathfinding ----
{
  const pri = new Uint8Array(PIC_W * PIC_H).fill(4);
  // Place solid NPC span in the middle of horizontal path at y=100, x=45..52.
  const path = findPath(
    { pri, w: 6, h: 12, horizon: 36, solids: [{ x1: 45, x2: 52, y: 100 }] },
    { x: 30, y: 100 },
    { x: 65, y: 100 },
  );
  const hitsNpc = path.some((p) => p.y === 100 && p.x <= 52 && p.x + 5 >= 45);
  check('Octile A* routes cleanly around solid NPC spans', path.length > 0 && !hitsNpc && path.at(-1)!.x === 65);

  // Diagonal efficiency: from (20, 80) to (40, 100) should take ~20 diagonal steps (not 40 L-shape steps).
  const diag = findPath({ pri, w: 6, h: 12, horizon: 36 }, { x: 20, y: 80 }, { x: 40, y: 100 });
  check('Octile A* produces direct diagonal paths', diag.length === 20, `len=${diag.length}`);

  // Surface rule: land walker avoids water (pri=3).
  for (let y = 80; y <= 120; y++) pri[y * PIC_W + 50] = 3;
  const landPath = findPath({ pri, w: 6, h: 12, horizon: 36, surface: 'land' }, { x: 30, y: 100 }, { x: 70, y: 100 });
  const touchesWater = landPath.some((p) => {
    for (let dx = 0; dx < 6; dx++) if (pri[p.y * PIC_W + p.x + dx] === 3) return true;
    return false;
  });
  check('pathfinder respects surface=land against water pixels (pri=3)', landPath.length > 0 && !touchesWater);

  // Thin block straddling cannot tunnel across.
  const thinBlock: BlockRect = { x1: 50, y1: 80, x2: 52, y2: 120 };
  check('blockCrossed prevents straddling/tunneling through thin block', blockCrossed(thinBlock, 44, 100, 48, 100, 6));

  // Perimeter nearestWalkable finds close valid cell quickly.
  const near = nearestWalkable({ pri, w: 6, h: 12, horizon: 36, surface: 'land' }, { x: 50, y: 100 }, undefined, 20);
  check('nearestWalkable finds valid perimeter cell outside water', near !== null && (near.x + 5 < 50 || near.x > 50));
}

// ---- 5. Multiplayer Anti-Griefing, Name Reservation, Packed Pic & Registry ----
{
  const res = makeResources(new Uint8Array([0]));
  const session = new AgiSession('TEST', res, () => {});
  const it = session.interp;
  it.flags[14] = 1; // menu enabled
  it.menus = [
    {
      title: 'File',
      items: [
        { text: 'Restart Game', controller: 5, enabled: true },
        { text: 'Disabled Item', controller: 6, enabled: false },
      ],
    },
  ];

  const ws1 = new MockWS();
  const ws2 = new MockWS();
  const ws3 = new MockWS();
  const p1 = session.join(ws1.asWS(), 'Game') as { id: string };
  const p2 = session.join(ws2.asWS(), 'alice') as { id: string };
  const p3 = session.join(ws3.asWS(), 'Alice') as { id: string };

  const rosterMsg = ws3.sent.filter((m) => m.type === 'agi_players').at(-1);
  const names = rosterMsg?.type === 'agi_players' ? rosterMsg.players : {};
  const n1 = names[p1.id] ?? '';
  const n2 = names[p2.id] ?? '';
  const n3 = names[p3.id] ?? '';
  check('uniqueName reserves "Game" to prevent system spoofing', n1.length > 0 && n1.toLowerCase() !== 'game', `got=${n1}`);
  check('uniqueName deduplicates names case-insensitively', n2.length > 0 && n3.length > 0 && n2.toLowerCase() !== n3.toLowerCase(), `${n2} vs ${n3}`);

  // Join sends compact packed agi_pic and only 1 initial agi_frame (with menus) to joiner.
  const joinPics = ws3.sent.filter((m) => m.type === 'agi_pic');
  const joinFrames = ws3.sent.filter((m) => m.type === 'agi_frame');
  check(
    'join sends packed agi_pic (<2KB for blank room)',
    joinPics.length === 1 && joinPics[0]!.type === 'agi_pic' && joinPics[0]!.packed.length < 2000,
    `len=${joinPics[0]?.type === 'agi_pic' ? joinPics[0].packed.length : -1}`,
  );
  check(
    'joiner receives single initial agi_frame with menus (no duplicate)',
    joinFrames.length === 1 && joinFrames[0]!.type === 'agi_frame' && Array.isArray(joinFrames[0]!.frame.menus),
    `frames=${joinFrames.length}`,
  );

  // Punctuation / filler word bypass of DISRUPTIVE_CMD is blocked.
  ws2.sent.length = 0;
  ws3.sent.length = 0;
  (session as unknown as { lastOwnerAct: number }).lastOwnerAct = 0;
  session.handle(p2.id, { type: 'agi_cmd', text: '!restart' });
  check(
    'punctuation bypass "!restart" blocked in multiplayer',
    ws2.sent.some((m) => m.type === 'chat' && /disabled/i.test(m.entry.text)),
  );
  session.handle(p3.id, { type: 'agi_cmd', text: 'the quit' });
  check(
    'filler-word bypass "the quit" blocked in multiplayer',
    ws3.sent.some((m) => m.type === 'chat' && /disabled/i.test(m.entry.text)),
  );

  // agi_menu rejects disabled controller AND blocks disruptive controller in multiplayer.
  ws1.sent.length = 0;
  session.handle(p1.id, { type: 'agi_menu', controller: 6 }); // disabled
  check('agi_menu rejects disabled controller', !it.controllers.has(6));
  session.handle(p1.id, { type: 'agi_menu', controller: 99 }); // unknown
  check('agi_menu rejects nonexistent controller', !it.controllers.has(99));
  session.handle(p1.id, { type: 'agi_menu', controller: 5 }); // Restart Game
  check(
    'agi_menu blocks disruptive Restart Game in multiplayer',
    !it.controllers.has(5) && ws1.sent.some((m) => m.type === 'chat' && /disabled/i.test(m.entry.text)),
  );

  session.leave(p1.id);
  session.leave(p2.id);
  session.leave(p3.id);

  // Registry.warned resets when creating a fresh session after drop.
  const reg = new Registry();
  (reg as unknown as { warned: boolean }).warned = true;
  reg.global();
  check('Registry resets warned flag when starting a new session', (reg as unknown as { warned: boolean }).warned === false);
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall agi checks passed');
process.exit(failures ? 1 : 0);
