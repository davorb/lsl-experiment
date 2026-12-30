// One AGI game per room code. The original logic runs on the server; players share the game state.
// Co-op model: the interpreter has a single "ego" (Larry). Whoever last typed a command (or is the
// first player) is its owner; every other player walks their own avatar around the same room and can
// take over Larry by typing a command or clicking "Drive Larry", at which point Larry safely swaps
// places with them when in normal walking state.
import type { WebSocket } from 'ws';
import { PIC_H, PIC_W, encodePicBuffers } from '../../../shared/agi/picture';
import { CHAT_MAX, MAX_PLAYERS, NAME_MAX, type ChatEntry, type ClientMessage, type ServerMessage } from '../../../shared/protocol';
import type { AgiFrame, AgiModal } from '../../../shared/agi/protocol';
import { AgiInterp, DX, DY, type Modal } from './interp';
import { blockCrossed } from './pathfind';
import type { AgiResources } from './resources';

// The original runs one cycle per (animation interval x 50ms); we tick at twice that rate so the default
// pace suits click-to-walk play. The game's own Speed menu still scales it.
const TICK_MS = 25;
const EXPIRY_MS = 10 * 60 * 1000;
const AUTO_ACK_MS = 30_000;
const PROMPT_ACK_MS = 60_000;
const CMD_COOLDOWN_MS = 450;
const GOTO_COOLDOWN_MS = 200;
const OWNER_GOTO_COOLDOWN_MS = 120;
const CLAIM_COOLDOWN_MS = 400;
const CLAIM_BURST = 3;
const KEY_COOLDOWN_MS = 120;
const OWNER_GRACE_MS = 2_500;
const OWNER_WALK_GRACE_MS = 4_000;
const OWNER_MAX_LOCK_MS = 12_000;
const RECLAIM_COOLDOWN_MS = 4_000;
const KEY_TAKEOVER_MS = 4_000;
const MODAL_MIN_READ_MS = 350;
const MODAL_NON_OWNER_READ_MS = 1_200;
const MODAL_TAKEOVER_IDLE_MS = 10_000;
const HINT_COOLDOWN_MS = 3_000;
const MAX_AVATAR_BFS_PER_TICK = 3;
const MAX_SPEED_PERIOD = 6;
const AVATAR_VIEW = 0;
const BACKPRESSURE_DROP_BYTES = 256 * 1024;
const BACKPRESSURE_KILL_BYTES = 2 * 1024 * 1024;

const RESERVED_NAMES = new Set(['game']);
/** Commands that do not depend on Larry's room coordinates and should not teleport or steal him. */
const NON_POSITIONAL_CMD = /^(inv(?:entory)?|score|status|help|about)$/i;
/** Commands that reset or disrupt the whole shared session when multiple people are playing. */
const DISRUPTIVE_CMD = /^(restart|quit|exit|bye|pause|save|restore|boss|slowest)(\s|$)/i;
/** Menu item titles blocked in multiplayer so nobody can reset/freeze/slow the shared game. */
const DISRUPTIVE_MENU = /\b(restart|quit|save|restore|pause|boss|slowest)\b/i;

function envFlag(name: string): boolean {
  const v = process.env[name]?.trim().toLowerCase();
  return Boolean(v && v !== '0' && v !== 'false' && v !== 'no' && v !== 'off');
}

function normalizeCmd(raw: string): string {
  let s = raw.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  while (/^(the|a|an|please)\s+/i.test(s)) s = s.replace(/^(the|a|an|please)\s+/i, '');
  return s;
}

interface Avatar {
  x: number;
  y: number;
  dir: number;
  loop: number;
  cel: number;
  room: number;
  target: { x: number; y: number } | null;
  path?: { x: number; y: number }[];
  stuck?: number;
  lastPlan?: number;
}

interface Conn {
  id: string;
  ws: WebSocket;
  name: string;
  lastChat: number;
  lastCmd: number;
  lastGoto: number;
  lastKey: number;
  lastActionAt: number;
  lostOwnerAt: number;
  claimTokens: number;
  lastClaimRefill: number;
  lastHints: Map<string, number>;
  staleFrame: boolean;
  staleMenus: boolean;
  avatar: Avatar;
}

interface ActiveModal {
  mid: number;
  modal: Modal;
  openedAt: number;
  timer: NodeJS.Timeout | null;
}

export class AgiSession {
  readonly interp: AgiInterp;
  private conns = new Map<string, Conn>();
  private chat: ChatEntry[] = [];
  private nextId = 1;
  private timer: NodeJS.Timeout | null = null;
  private expiry: NodeJS.Timeout | null = null;
  private owner: string | null = null;
  private ownerSince = 0;
  private lastOwnerAct = 0;
  private nextClaimer: { id: string; expiresAt: number } | null = null;
  private ticks = 0;
  private cycleDue = 0;
  private cycleGen: Generator<Modal, void, unknown> | null = null;
  private modal: ActiveModal | null = null;
  private nextMid = 1;
  private sentPicVersion = -1;
  private lastRoom = -1;
  private startedAt = Date.now();
  private waiting = false;
  private lastFramePayload = '';
  private lastMenuJson = '';
  private needGather = false;

  constructor(readonly code: string, res: AgiResources, private onDead: (code: string) => void) {
    this.interp = new AgiInterp(res);
    this.interp.isMultiplayer = false;
    if (envFlag('LSL_SKIP_INTRO')) this.skipIntro();
  }

  /** Dev aid: use the game's own restart path (flag 6) to skip the title and age quiz and start in room 11. */
  private skipIntro(): void {
    const it = this.interp;
    it.flags[6] = 1;
    for (let i = 0; i < 400 && it.vars[0] !== 11; i++) {
      it.nowMs += TICK_MS * 2;
      const gen = it.cycle();
      let r = gen.next();
      while (!r.done) r = gen.next(undefined);
    }
    for (let i = 0; i < 30; i++) {
      it.nowMs += TICK_MS * 2;
      const gen = it.cycle();
      let r = gen.next();
      while (!r.done) r = gen.next(undefined);
    }
    this.lastRoom = it.vars[0]!;
  }

  get size(): number {
    return this.conns.size;
  }

  // ---- connections ------------------------------------------------------------------------

  private sendRaw(c: Conn, raw: string, opts?: { droppable?: boolean; isFrame?: boolean; hasMenus?: boolean }): boolean {
    if (c.ws.readyState !== c.ws.OPEN) return false;
    const buffered = c.ws.bufferedAmount ?? 0;
    if (buffered > BACKPRESSURE_KILL_BYTES) {
      if (typeof c.ws.terminate === 'function') c.ws.terminate();
      return false;
    }
    if (opts?.droppable && buffered > BACKPRESSURE_DROP_BYTES) {
      if (opts.isFrame) c.staleFrame = true;
      if (opts.hasMenus) c.staleMenus = true;
      return false;
    }
    try {
      c.ws.send(raw, (err) => {
        if (err && typeof c.ws.terminate === 'function') c.ws.terminate();
      });
      return true;
    } catch {
      if (typeof c.ws.terminate === 'function') c.ws.terminate();
      return false;
    }
  }

  private send(c: Conn, msg: ServerMessage, opts?: { droppable?: boolean }): boolean {
    return this.sendRaw(c, JSON.stringify(msg), opts);
  }

  private broadcastRaw(raw: string, opts?: { droppable?: boolean; except?: string; isFrame?: boolean; hasMenus?: boolean }): void {
    for (const c of this.conns.values()) {
      if (opts?.except && c.id === opts.except) continue;
      this.sendRaw(c, raw, opts);
    }
  }

  private broadcast(msg: ServerMessage, opts?: { droppable?: boolean; except?: string }): void {
    this.broadcastRaw(JSON.stringify(msg), opts);
  }

  private notice(c: Conn, text: string, category = 'general'): void {
    const now = Date.now();
    const last = c.lastHints.get(category) ?? 0;
    if (now - last < HINT_COOLDOWN_MS) return;
    c.lastHints.set(category, now);
    this.send(c, { type: 'chat', entry: { id: 'sys', name: 'Game', text, t: now } });
  }

  private uniqueName(wanted: string | undefined): string {
    const taken = new Set([...this.conns.values()].map((c) => c.name.toLowerCase()));
    const clean = (wanted ?? '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, NAME_MAX);
    if (clean && !RESERVED_NAMES.has(clean.toLowerCase()) && !taken.has(clean.toLowerCase())) return clean;
    for (let n = 1; ; n++) {
      const guest = `Guest${n}`;
      if (!taken.has(guest.toLowerCase())) return guest;
    }
  }

  private pickMostActiveOwner(): string | null {
    let best: Conn | null = null;
    for (const c of this.conns.values()) {
      if (!best || c.lastActionAt > best.lastActionAt) best = c;
    }
    return best?.id ?? null;
  }

  /** Dimensions of the standard walking Larry sprite (View 0), independent of any cutscene/sitting view on ego. */
  private avatarSize(): { w: number; h: number } {
    const v0 = this.interp.res.view(AVATAR_VIEW)?.loops[0]?.cels[0];
    if (v0) return { w: v0.w, h: v0.h };
    const ego = this.interp.objs[0]!;
    return { w: this.interp.celW(ego), h: this.interp.celH(ego) };
  }

  /** Build a valid avatar positioned at ego's current spot, or marked unplaced (`room: -1`) if ego isn't ready. */
  private avatarAtEgo(): Avatar {
    const it = this.interp;
    const ego = it.objs[0]!;
    if (!ego.drawn || this.needGather || !it.playerControl) {
      return { x: ego.x, y: ego.y, dir: 0, loop: 2, cel: 0, room: -1, target: null };
    }
    const { w, h } = this.avatarSize();
    const pos = { x: ego.x, y: ego.y };
    const spot = it.snapWalkable(w, h, pos, { clearObjs: true, from: pos });
    if (!spot) return { x: ego.x, y: ego.y, dir: 0, loop: 2, cel: 0, room: -1, target: null };
    return { x: spot.x, y: spot.y, dir: 0, loop: ego.loop < 4 ? ego.loop : 2, cel: 0, room: it.vars[0]!, target: null };
  }

  join(ws: WebSocket, wantedName: string | undefined): { id: string } | string {
    if (this.conns.size >= MAX_PLAYERS) return 'Room is full.';
    if (this.expiry) { clearTimeout(this.expiry); this.expiry = null; }
    const now = Date.now();
    const id = `p${this.nextId++}`;
    const c: Conn = {
      id,
      ws,
      name: this.uniqueName(wantedName),
      lastChat: 0,
      lastCmd: 0,
      lastGoto: 0,
      lastKey: 0,
      lastActionAt: now,
      lostOwnerAt: 0,
      claimTokens: CLAIM_BURST,
      lastClaimRefill: now,
      lastHints: new Map(),
      staleFrame: false,
      staleMenus: false,
      avatar: this.avatarAtEgo(),
    };
    this.conns.set(id, c);
    this.interp.isMultiplayer = this.conns.size > 1;
    if (!this.owner) {
      this.owner = id;
      this.ownerSince = now;
      this.lastOwnerAct = 0;
    }
    this.send(c, { type: 'agi_welcome', playerId: id, chat: this.chat });
    this.broadcastPlayers();
    this.send(c, this.buildPicMessage());
    if (this.conns.size === 1) this.sentPicVersion = this.interp.picVersion;
    // Music is broadcast once when the game starts it, so a late joiner (or a reload) gets the current
    // sound here; it restarts from the top rather than from where everyone else is.
    if (this.interp.sound) this.send(c, { type: 'agi_sound', n: this.interp.sound.n });

    // Send a single initial full frame (including menus) directly to the newly joined client.
    const initialFrame = this.buildFrame(true);
    const initialPayload = JSON.stringify({ type: 'agi_frame', frame: initialFrame });
    this.sendRaw(c, initialPayload);
    if (this.conns.size === 1) {
      this.lastFramePayload = initialPayload;
      this.lastMenuJson = JSON.stringify(initialFrame.menus ?? []);
    } else {
      // Only notify existing players so the joiner never receives a duplicate frame.
      this.pushFrame(id);
    }

    if (this.modal) {
      if (!this.modal.timer) {
        this.modal.openedAt = now;
        this.armModalTimer(this.modal);
      }
      this.send(c, { type: 'agi_modal', mid: this.modal.mid, modal: this.modal.modal as AgiModal, owner: this.owner });
    }
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    return { id };
  }

  leave(id: string): void {
    if (!this.conns.delete(id)) return;
    this.interp.isMultiplayer = this.conns.size > 1;
    if (this.nextClaimer?.id === id) this.nextClaimer = null;
    if (this.owner === id) {
      if (this.interp.playerControl) { this.interp.vars[6] = 0; this.interp.setWalkTarget(null); }
      this.owner = this.pickMostActiveOwner();
      this.ownerSince = Date.now();
      this.lastOwnerAct = 0;
      // Re-broadcast an active modal with the new owner and refresh its timer so prompts never deadlock.
      if (this.modal && this.conns.size > 0) {
        this.modal.openedAt = Date.now();
        this.armModalTimer(this.modal);
        this.broadcast({ type: 'agi_modal', mid: this.modal.mid, modal: this.modal.modal as AgiModal, owner: this.owner });
      }
    }
    if (this.conns.size === 0) {
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      if (this.modal?.timer) { clearTimeout(this.modal.timer); this.modal.timer = null; }
      this.expiry = setTimeout(() => this.onDead(this.code), EXPIRY_MS);
      this.expiry.unref();
      return;
    }
    this.broadcastPlayers();
    this.pushFrame();
  }

  /** Send the current frame now (optionally excluding one connection that already received it). */
  private pushFrame(except?: string): void {
    const { payload, includeMenus } = this.serializeFrame(false);
    this.lastFramePayload = payload;
    this.broadcastRaw(payload, { droppable: true, except, isFrame: true, hasMenus: includeMenus });
  }

  /** Re-sync any client that dropped an earlier frame due to transient backpressure once its buffer drains. */
  private flushStaleClients(): void {
    let basePayload: string | null = null;
    let menuPayload: string | null = null;
    for (const c of this.conns.values()) {
      if (!c.staleFrame && !c.staleMenus) continue;
      if (c.ws.readyState !== c.ws.OPEN) continue;
      if ((c.ws.bufferedAmount ?? 0) > BACKPRESSURE_DROP_BYTES) continue;
      if (c.staleMenus) {
        menuPayload ??= JSON.stringify({ type: 'agi_frame', frame: this.buildFrame(true) });
        if (this.sendRaw(c, menuPayload)) {
          c.staleFrame = false;
          c.staleMenus = false;
        }
      } else {
        basePayload ??= JSON.stringify({ type: 'agi_frame', frame: this.buildFrame(false) });
        if (this.sendRaw(c, basePayload)) {
          c.staleFrame = false;
        }
      }
    }
  }

  private broadcastPlayers(): void {
    const players: Record<string, string> = {};
    for (const c of this.conns.values()) players[c.id] = c.name;
    this.broadcast({ type: 'agi_players', players });
  }

  private isOwnerLockedModal(m: Modal): boolean {
    return m.kind === 'string' || m.kind === 'number' || (m.kind === 'inventory' && m.select);
  }

  private isDisruptiveMenuController(controller: number): boolean {
    for (const menu of this.interp.menus) {
      for (const item of menu.items) {
        if (item.controller === controller && DISRUPTIVE_MENU.test(item.text)) return true;
      }
    }
    return false;
  }

  private consumeClaimToken(c: Conn, now: number): boolean {
    const elapsed = Math.max(0, now - c.lastClaimRefill);
    if (elapsed > 0) {
      c.claimTokens = Math.min(CLAIM_BURST, c.claimTokens + elapsed / CLAIM_COOLDOWN_MS);
      c.lastClaimRefill = now;
    }
    if (c.claimTokens < 1) return false;
    c.claimTokens -= 1;
    return true;
  }

  // ---- input --------------------------------------------------------------------------------

  handle(id: string, msg: ClientMessage): void {
    const c = this.conns.get(id);
    if (!c) return;
    const now = Date.now();
    c.lastActionAt = now;

    switch (msg.type) {
      case 'chat':
        this.say(c, msg.text);
        break;

      case 'agi_claim': {
        if (this.modal) {
          if (!this.isOwnerLockedModal(this.modal.modal)) return;
          if (this.owner && this.owner !== id) {
            const idleSince = Math.max(this.lastOwnerAct, this.modal.openedAt);
            if (now - idleSince < MODAL_TAKEOVER_IDLE_MS) {
              const prev = this.conns.get(this.owner);
              if (prev) this.notice(c, `${prev.name} is answering the prompt — you can take over if they stay idle.`, 'modal_lock');
              return;
            }
          }
          if (!this.consumeClaimToken(c, now)) return;
          this.claimEgo(c, { teleport: false, force: true });
          return;
        }
        if (this.waiting || this.interp.isWaiting) return;
        if (!this.consumeClaimToken(c, now)) return;
        this.claimEgo(c, { teleport: true });
        break;
      }

      case 'agi_cmd': {
        if (this.modal) return;
        const text = msg.text.trim().slice(0, 120);
        if (!text) return;
        if (now - c.lastCmd < CMD_COOLDOWN_MS) return;

        const normalized = normalizeCmd(text);
        if (this.conns.size > 1 && DISRUPTIVE_CMD.test(normalized)) {
          this.notice(c, 'That command is disabled while others are playing.', 'disruptive');
          return;
        }
        // Check acceptInput BEFORE claiming ego or teleporting Larry so commands are never silently dropped.
        if (!this.interp.acceptInput) {
          this.notice(c, "You can't type commands right now.", 'no_input');
          return;
        }
        if (NON_POSITIONAL_CMD.test(normalized)) {
          // Run non-positional info commands without stealing ego or interrupting the owner's walk.
          c.lastCmd = now;
          if (!this.interp.enterCommand(text)) {
            this.notice(c, 'Wait a moment before sending another command.', 'cmd_busy');
          }
          break;
        }
        if (this.waiting || this.interp.isWaiting) return;
        if (!this.claimEgo(c, { teleport: true })) return;
        c.lastCmd = now;
        if (!this.interp.enterCommand(text)) {
          this.notice(c, 'Wait a moment before sending another command.', 'cmd_busy');
        }
        break;
      }

      case 'agi_dir': {
        if (this.waiting || this.interp.isWaiting) return;
        if (this.owner === id) {
          this.interp.setDirection(msg.dir);
          if (msg.dir !== 0) this.lastOwnerAct = now;
        } else if (c.avatar.room === this.interp.vars[0]) {
          c.avatar.dir = msg.dir;
          c.avatar.target = null;
          c.avatar.path = undefined;
        }
        break;
      }

      case 'agi_goto': {
        if (this.waiting || this.interp.isWaiting) return;
        const target = {
          x: Math.max(0, Math.min(PIC_W - 1, Math.round(msg.x))),
          y: Math.max(0, Math.min(PIC_H - 1, Math.round(msg.y))),
        };
        if (this.owner === id) {
          if (now - c.lastGoto < OWNER_GOTO_COOLDOWN_MS) return;
          c.lastGoto = now;
          this.interp.setWalkTarget(target);
          this.lastOwnerAct = now;
        } else if (c.avatar.room === this.interp.vars[0]) {
          if (now - c.lastGoto < OWNER_GOTO_COOLDOWN_MS) return;
          c.lastGoto = now;
          c.avatar.target = target;
          c.avatar.path = undefined;
          c.avatar.dir = 0;
        }
        break;
      }

      case 'agi_key': {
        if (this.modal) return;
        const isSpecialKey = msg.ascii === 0 || msg.ascii < 32 || msg.scan >= 59;
        if (isSpecialKey && now - c.lastKey < KEY_COOLDOWN_MS) return;
        if (isSpecialKey) c.lastKey = now;
        const boundCtrl = this.interp.controllerForKey(msg.ascii, msg.scan);
        if (this.conns.size > 1 && boundCtrl !== undefined && this.isDisruptiveMenuController(boundCtrl)) {
          this.notice(c, 'That shortcut is disabled while others are playing.', 'disruptive');
          return;
        }
        if (this.owner === id) {
          this.interp.pressKey(msg.ascii, msg.scan);
          this.lastOwnerAct = now;
        } else if (!this.interp.acceptInput && (!this.owner || now - this.lastOwnerAct >= KEY_TAKEOVER_MS)) {
          // On keypress-only screens (quiz, Help, Casino), don't let an AFK owner freeze everyone.
          if (this.claimEgo(c, { teleport: false, force: true })) this.interp.pressKey(msg.ascii, msg.scan);
        }
        break;
      }

      case 'agi_menu': {
        if (this.modal) return;
        if (now - c.lastCmd < CMD_COOLDOWN_MS) return;
        if (!this.interp.isControllerEnabled(msg.controller)) return;
        if (this.conns.size > 1 && this.isDisruptiveMenuController(msg.controller)) {
          this.notice(c, 'That menu action is disabled while others are playing.', 'disruptive');
          return;
        }
        if (!this.claimEgo(c, { teleport: false })) return;
        c.lastCmd = now;
        this.interp.pressController(msg.controller);
        break;
      }

      case 'agi_ack':
        this.ack(c, msg.mid, msg.value);
        break;

      default:
        break;
    }
  }

  announce(text: string): void {
    this.broadcast({ type: 'chat', entry: { id: 'sys', name: 'Game', text, t: Date.now() } });
  }

  private resetSessionState(announceText?: string): void {
    if (this.modal) {
      if (this.modal.timer) clearTimeout(this.modal.timer);
      this.broadcast({ type: 'agi_modal_close', mid: this.modal.mid });
      this.modal = null;
    }
    this.cycleGen = null;
    this.waiting = false;
    this.cycleDue = 0;
    this.interp.reset();
    this.interp.isMultiplayer = this.conns.size > 1;
    if (envFlag('LSL_SKIP_INTRO')) this.skipIntro();
    this.owner = this.pickMostActiveOwner();
    this.ownerSince = Date.now();
    this.lastOwnerAct = 0;
    this.nextClaimer = null;
    this.lastRoom = -1;
    this.lastFramePayload = '';
    this.lastMenuJson = '';
    this.needGather = true;
    for (const c of this.conns.values()) {
      c.avatar.room = -1;
      c.avatar.target = null;
      c.avatar.path = undefined;
      c.avatar.dir = 0;
    }
    this.broadcast({ type: 'agi_sound', n: null });
    this.broadcastPic();
    this.pushFrame();
    if (announceText) this.announce(announceText);
  }

  /** Start the game over for everyone connected (scheduled every couple of hours). */
  hardReset(): void {
    this.resetSessionState('The game has restarted.');
  }

  /**
   * Hand the ego to this player. Only swaps Larry's room position when Larry is in a normal walking
   * state and the target avatar is at a valid, collision-free, reachable spot in the current room.
   */
  private claimEgo(c: Conn, opts: { teleport?: boolean; force?: boolean } = {}): boolean {
    const now = Date.now();
    if (this.owner === c.id) {
      this.lastOwnerAct = now;
      return true;
    }

    const prev = this.owner ? this.conns.get(this.owner) : null;
    if (prev && !opts.force) {
      const grace = this.interp.walkTarget ? OWNER_WALK_GRACE_MS : OWNER_GRACE_MS;
      const recentlyActive = now - this.lastOwnerAct < grace;
      const withinTurnCap = now - this.ownerSince < OWNER_MAX_LOCK_MS;

      if (recentlyActive && withinTurnCap) {
        // Reserve next turn for the first waiting player so two tabs can't ping-pong lock out a third.
        if (!this.nextClaimer || now >= this.nextClaimer.expiresAt || !this.conns.has(this.nextClaimer.id)) {
          this.nextClaimer = { id: c.id, expiresAt: now + OWNER_MAX_LOCK_MS + 4_000 };
        }
        this.notice(c, `${prev.name} is driving Larry right now — try again in a moment.`, 'grace');
        return false;
      }

      // Prevent 2-tab ping-pong lockout: if another player has been waiting in line, or this player just
      // lost ownership moments ago while the current owner is still actively driving, defer cleanly.
      if (
        this.nextClaimer &&
        this.nextClaimer.id !== c.id &&
        now < this.nextClaimer.expiresAt &&
        this.conns.has(this.nextClaimer.id) &&
        now - this.lastOwnerAct < grace + 3_000
      ) {
        const waiter = this.conns.get(this.nextClaimer.id)!;
        this.notice(c, `${waiter.name} is next in line to drive Larry — try again shortly.`, 'queue');
        return false;
      }
      if (recentlyActive && now - c.lostOwnerAt < RECLAIM_COOLDOWN_MS) {
        this.notice(c, `Give ${prev.name} a moment with Larry before reclaiming.`, 'reclaim');
        return false;
      }
    }

    const it = this.interp;
    const ego = it.objs[0]!;
    // Always sync the outgoing owner's avatar to ego's real position so it is never left stale at (0,0) or an old room.
    if (prev) {
      prev.lostOwnerAt = now;
      prev.avatar = this.avatarAtEgo();
    }

    const canSwap =
      opts.teleport !== false &&
      !this.waiting &&
      !it.isWaiting &&
      it.playerControl &&
      ego.drawn &&
      !this.needGather &&
      ego.view === AVATAR_VIEW &&
      ego.motion === 'normal' &&
      !ego.fixedPri &&
      !ego.ignoreBlocks &&
      !ego.ignoreObjs &&
      !ego.ignoreHorizon &&
      ego.surface === 'any' &&
      c.avatar.room === it.vars[0]!;

    if (canSwap) {
      const w = it.celW(ego), h = it.celH(ego);
      const from = { x: ego.x, y: ego.y };
      const spot = it.snapWalkable(w, h, { x: c.avatar.x, y: c.avatar.y }, { clearObjs: true, from });
      if (spot && it.isReachable(w, h, from, spot, false)) {
        ego.x = spot.x;
        ego.y = spot.y;
      }
    }
    if (it.playerControl && !this.waiting && !it.isWaiting) {
      it.vars[6] = 0;
      it.setWalkTarget(null);
    }

    c.avatar.dir = 0;
    c.avatar.target = null;
    c.avatar.path = undefined;
    this.owner = c.id;
    this.ownerSince = now;
    this.lastOwnerAct = now;
    if (this.nextClaimer?.id === c.id) this.nextClaimer = null;
    if (this.modal) {
      this.modal.openedAt = now;
      this.armModalTimer(this.modal);
      this.broadcast({ type: 'agi_modal', mid: this.modal.mid, modal: this.modal.modal as AgiModal, owner: this.owner });
    }
    this.pushFrame();
    return true;
  }

  private say(c: Conn, raw: string): void {
    const jump = /^\/room (\d{1,2})$/.exec(raw.trim());
    if (jump && envFlag('LSL_DEV')) { this.interp.requestRoom(Number(jump[1])); return; }
    const now = Date.now();
    if (now - c.lastChat < 300) return;
    const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, CHAT_MAX);
    if (!text) return;
    c.lastChat = now;
    const entry: ChatEntry = { id: c.id, name: c.name, text, t: now };
    this.chat.push(entry);
    if (this.chat.length > 50) this.chat.shift();
    this.broadcast({ type: 'chat', entry });
  }

  // ---- modals ---------------------------------------------------------------------------------

  private armModalTimer(entry: ActiveModal): void {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    const { mid, modal } = entry;
    // Every modal auto-resolves eventually so an idle or disconnected player can never freeze the room.
    if (modal.kind === 'print' || modal.kind === 'message' || modal.kind === 'showobj') {
      entry.timer = setTimeout(() => this.resolve(mid, undefined), AUTO_ACK_MS);
    } else if (modal.kind === 'inventory') {
      entry.timer = setTimeout(() => this.resolve(mid, 255), AUTO_ACK_MS);
    } else if (modal.kind === 'string') {
      entry.timer = setTimeout(() => this.resolve(mid, ''), PROMPT_ACK_MS);
    } else if (modal.kind === 'number') {
      entry.timer = setTimeout(() => this.resolve(mid, 0), PROMPT_ACK_MS);
    }
  }

  private openModal(modal: Modal): void {
    const mid = this.nextMid++;
    const entry: ActiveModal = { mid, modal, openedAt: Date.now(), timer: null };
    if (this.conns.size > 0) this.armModalTimer(entry);
    this.modal = entry;
    this.broadcast({ type: 'agi_modal', mid, modal: modal as AgiModal, owner: this.owner });
  }

  private ack(c: Conn, mid: number, value: string | number | undefined): void {
    if (!this.modal || this.modal.mid !== mid) return;
    const modal = this.modal.modal;
    const now = Date.now();

    // Prompts (and selectable inventory dialogs) belong to the player driving Larry.
    if (this.isOwnerLockedModal(modal) && this.owner && this.owner !== c.id) return;

    // In multiplayer, prevent accidental click-through or impatient non-owners skipping shared dialogs.
    if (
      this.conns.size > 1 &&
      (modal.kind === 'print' || modal.kind === 'message' || modal.kind === 'showobj')
    ) {
      const age = now - this.modal.openedAt;
      if (age < MODAL_MIN_READ_MS) return;
      if (this.owner && this.owner !== c.id && age < MODAL_NON_OWNER_READ_MS) return;
    }

    if (this.owner === c.id) this.lastOwnerAct = now;
    this.resolve(mid, value);
  }

  private resolve(mid: number, value: string | number | undefined): void {
    const m = this.modal;
    if (!m || m.mid !== mid) return;
    if (m.timer) clearTimeout(m.timer);
    this.modal = null;
    this.broadcast({ type: 'agi_modal_close', mid });
    this.advance(value);
  }

  // ---- the driver -------------------------------------------------------------------------------

  private tick(): void {
    this.ticks++;
    if (this.modal) {
      // The game clock stands still while a dialog is open, but keep the sound clock synced with real time.
      this.interp.advanceSoundClock(TICK_MS);
      this.flushStaleClients();
      return;
    }
    this.interp.nowMs += TICK_MS;
    if (this.waiting) { this.waiting = false; this.advance(undefined); return; }
    if (!this.cycleGen) {
      this.cycleDue++;
      const period = Math.min(MAX_SPEED_PERIOD, Math.max(1, this.interp.vars[10]!));
      if (this.cycleDue < period) {
        this.flushStaleClients();
        return;
      }
      this.cycleDue = 0;
      this.cycleGen = this.interp.cycle();
      this.advance(undefined);
    }
  }

  /** Run the suspended cycle until it finishes or asks for another dialog. */
  private advance(answer: unknown): void {
    if (!this.cycleGen) return;
    try {
      const r = this.cycleGen.next(answer);
      if (!r.done) {
        this.flush(); // show the current picture/text before pausing, not only at the end of a cycle
        if (r.value.kind === 'wait') { this.waiting = true; return; }
        this.openModal(r.value);
        return;
      }
    } catch (err) {
      console.error('AGI interpreter error:', err);
      this.resetSessionState('The game hit an error and restarted.');
      return;
    }
    this.cycleGen = null;
    this.afterCycle();
  }

  private afterCycle(): void {
    const it = this.interp;
    const roomChanged = it.vars[0] !== this.lastRoom;
    this.lastRoom = it.vars[0]!;
    const ego = it.objs[0]!;
    // Everyone arrives together, but only once the game hands Larry back (a cutscene may still be moving
    // him): avatars gather on walkable ground at his final spot.
    if (roomChanged) {
      this.needGather = true;
      for (const c of this.conns.values()) {
        c.avatar.room = -1;
        c.avatar.target = null;
        c.avatar.path = undefined;
        c.avatar.dir = 0;
      }
    }
    if (this.needGather && ego.drawn && it.playerControl) {
      this.needGather = false;
      this.placeAround();
    }
    if (!this.needGather) this.stepAvatars();
    this.flush();
  }

  private drainNotices(): void {
    const notices = this.interp.notices;
    if (!notices.length) return;
    for (const text of notices.splice(0)) {
      const ownerConn = this.owner ? this.conns.get(this.owner) : null;
      if (ownerConn) this.notice(ownerConn, text, `vm:${text}`);
      else this.announce(text);
    }
  }

  /** Send pending sounds, VM notices, a changed picture and a changed frame to everyone. */
  private flush(): void {
    const it = this.interp;
    this.drainNotices();
    for (const n of it.soundQueue.splice(0)) this.broadcast({ type: 'agi_sound', n });
    for (const e of it.effects.splice(0)) this.broadcast({ type: 'agi_shake', n: e.n });
    if (it.picVersion !== this.sentPicVersion) this.broadcastPic();
    const { payload, includeMenus } = this.serializeFrame(false);
    if (payload !== this.lastFramePayload) {
      this.lastFramePayload = payload;
      this.broadcastRaw(payload, { droppable: true, isFrame: true, hasMenus: includeMenus });
    }
    this.flushStaleClients();
  }

  // ---- avatars (non-owner players) --------------------------------------------------------------

  /** Everyone arrives on Larry's spot, the one position the game itself guarantees is valid. */
  private placeAround(): void {
    for (const c of this.conns.values()) {
      if (c.id === this.owner) continue;
      c.avatar = this.avatarAtEgo();
    }
  }

  private stepAvatars(): void {
    const it = this.interp;
    const ego = it.objs[0]!;
    const room = it.vars[0]!;
    const { w, h } = this.avatarSize();
    const step = Math.max(1, ego.stepSize);
    const now = Date.now();
    let bfsBudget = MAX_AVATAR_BFS_PER_TICK;

    for (const c of this.conns.values()) {
      if (c.id === this.owner) continue;
      if (c.avatar.room !== room) {
        if (ego.drawn && it.playerControl) c.avatar = this.avatarAtEgo();
        continue;
      }
      const a = c.avatar;
      let dir = a.dir;
      let wp: { x: number; y: number } | null = null;
      let wpIdx = -1;

      if (a.target) {
        if (!a.path) {
          if (bfsBudget <= 0 || now - (a.lastPlan ?? 0) < GOTO_COOLDOWN_MS) continue;
          bfsBudget--;
          a.lastPlan = now;
          a.path = it.plan(w, h, { x: a.x, y: a.y }, { x: a.target.x - w / 2, y: a.target.y });
        }
        // Advance past any prefix waypoints already reached (handles stepSize >= 2 without stalling).
        const scanLim = Math.min(a.path.length, step * 2 + 2);
        let matched = -1;
        for (let k = 0; k < scanLim; k++) {
          if (a.path[k]!.x === a.x && a.path[k]!.y === a.y) matched = k;
        }
        if (matched >= 0) a.path.splice(0, matched + 1);

        if (!a.path.length) {
          a.target = null;
          a.path = undefined;
          dir = 0;
        } else {
          wpIdx = Math.min(step, a.path.length) - 1;
          wp = a.path[wpIdx]!;
          dir = [[8, 1, 2], [7, 0, 3], [6, 5, 4]][Math.sign(wp.y - a.y) + 1]![Math.sign(wp.x - a.x) + 1]!;
        }
        a.dir = dir;
      }
      if (dir === 0) { a.cel = 0; continue; }

      const moveStep = wp
        ? Math.max(1, Math.min(step, Math.max(Math.abs(wp.x - a.x), Math.abs(wp.y - a.y))))
        : step;
      let nx = a.x + DX[dir]! * moveStep;
      let ny = a.y + DY[dir]! * moveStep;
      nx = Math.max(0, Math.min(PIC_W - w, nx));
      ny = Math.max(it.horizon + 1, Math.min(PIC_H - 1, ny));

      let blocked = false;
      for (let i = 0; i < w; i++) {
        const p = it.pic.priority[ny * PIC_W + nx + i]!;
        if (p === 0 || p === 1) blocked = true;
      }
      // Solid objects (the pimp, a doorman...) and the room's block rectangle stop avatars like they stop Larry.
      if (!blocked) {
        for (let j = 1; j < it.objs.length && !blocked; j++) {
          const q = it.objs[j]!;
          if (!q.animated || !q.drawn || q.ignoreObjs) continue;
          const overlapX = nx <= q.x + it.celW(q) && nx + w >= q.x;
          if (overlapX && (ny === q.y || (a.y - q.y) * (ny - q.y) < 0)) blocked = true;
        }
        if (it.block && blockCrossed(it.block, a.x, a.y, nx, ny, w)) blocked = true;
      }
      if (!blocked) {
        a.x = nx;
        a.y = ny;
        a.stuck = 0;
        if (a.path && wp && wpIdx >= 0) {
          // Consume the waypoints covered by this step.
          const endScan = Math.min(a.path.length, wpIdx + 2);
          let hit = -1;
          for (let k = 0; k < endScan; k++) {
            if (a.path[k]!.x === nx && a.path[k]!.y === ny) hit = k;
          }
          if (hit >= 0) {
            a.path.splice(0, hit + 1);
          } else if (Math.abs(nx - wp.x) <= 1 && Math.abs(ny - wp.y) <= 1) {
            a.path.splice(0, wpIdx + 1);
          }
        }
      } else if (a.target && (a.stuck = (a.stuck ?? 0) + 1) > 8) {
        a.target = null;
        a.path = undefined;
        a.dir = 0;
        a.stuck = 0;
      }
      a.loop = dir === 1 ? 3 : dir === 5 ? 2 : [6, 7, 8].includes(dir) ? 1 : 0;
      const celCount = Math.max(1, it.loopCelCount(AVATAR_VIEW, a.loop));
      a.cel = (a.cel + 1) % celCount;
    }
  }

  // ---- state for clients ------------------------------------------------------------------------

  private buildPicMessage(): ServerMessage {
    const it = this.interp;
    const packed = encodePicBuffers(it.pic.visual, it.pic.priority);
    return { type: 'agi_pic', version: it.picVersion, packed: Buffer.from(packed).toString('base64') };
  }

  private broadcastPic(): void {
    this.sentPicVersion = this.interp.picVersion;
    this.broadcast(this.buildPicMessage());
  }

  private buildFrame(includeMenus: boolean): AgiFrame {
    const it = this.interp;
    const room = it.vars[0]!;
    const frame: AgiFrame = {
      room,
      picVersion: it.picVersion,
      objs: it.visibleObjects(),
      texts: it.texts.filter((t) => t.screen === it.textMode).map(({ row, col, text, fg, bg }) => ({ row, col, text, fg, bg })),
      textMode: it.textMode,
      statusLine: it.statusLine,
      score: it.vars[3]!,
      maxScore: it.vars[7]!,
      soundOn: it.flags[9] === 1,
      accept: it.acceptInput,
      egoOwner: this.owner,
      avatars: [...this.conns.values()]
        .filter((c) => c.id !== this.owner && !this.needGather && c.avatar.room === room)
        .map((c) => ({ id: c.id, name: c.name, x: c.avatar.x, y: c.avatar.y, loop: c.avatar.loop, cel: c.avatar.cel })),
    };
    if (includeMenus) {
      frame.menus = it.menus.map((m) => ({ title: m.title, items: m.items.map((i) => ({ ...i })) }));
    }
    return frame;
  }

  private serializeFrame(forceMenus: boolean): { frame: AgiFrame; payload: string; includeMenus: boolean } {
    const menus = this.interp.menus.map((m) => ({ title: m.title, items: m.items.map((i) => ({ ...i })) }));
    const menuJson = JSON.stringify(menus);
    const includeMenus = forceMenus || menuJson !== this.lastMenuJson;
    if (includeMenus) this.lastMenuJson = menuJson;
    const frame = this.buildFrame(false);
    if (includeMenus) frame.menus = menus;
    return { frame, payload: JSON.stringify({ type: 'agi_frame', frame }), includeMenus };
  }

  /** For tests and debugging. */
  uptimeMs(): number {
    return Date.now() - this.startedAt;
  }
}
