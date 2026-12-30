// Client for the AGI-interpreter mode: DOM chrome (status, command line, dialogs) around the Pixi scene.
import { Application } from 'pixi.js';
import { decodePicBuffers, EGA } from '../../../shared/agi/picture';
import type { AgiFrame, AgiModal } from '../../../shared/agi/protocol';
import { parseSound } from '../../../shared/agi/sound';
import type { ChatEntry, ServerMessage } from '../../../shared/protocol';
import { viewCelDataUrl } from '../content';
import type { Net } from '../net';
import { AgiScene, DISP_H, DISP_W } from './scene';
import { Synth, scheduleSound } from './sound';

const b64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rgb = (c: number): string => `rgb(${EGA[c & 15]!.join(',')})`;

function el<T extends HTMLElement>(tag: string, props: Partial<T> = {}, ...kids: (Node | string)[]): T {
  const e = document.createElement(tag) as T;
  Object.assign(e, props);
  e.append(...kids);
  return e;
}

const LOAD_QUIPS = [
  'Larry is checking his breath…',
  'Straightening the leisure suit…',
  'Counting the bar stools…',
  'Looking for a quarter for the payphone…',
  'Asking the bartender for directions…',
  'Dodging a puddle of something questionable…',
  'Combing the three remaining hairs…',
];

const ARROW_DIR: Record<string, [number, number]> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
const DIR_OF = (dx: number, dy: number): number => [[8, 1, 2], [7, 0, 3], [6, 5, 4]][dy + 1]![dx + 1]!;
const FKEY_SCAN: Record<string, number> = { F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64, F7: 65, F8: 66, F9: 67, F10: 68, F11: 87, F12: 88 };
const MODAL_DEBOUNCE_MS = 250;
const MAX_HISTORY = 30;

export class AgiGame {
  private scene!: AgiScene;
  private frame: AgiFrame | null = null;
  private names: Record<string, string> = {};
  private modalId: number | null = null;
  private modalKind: AgiModal['kind'] | null = null;
  private modalOwnerLocked = false;
  private modalOwner: string | null = null;
  private modalOpenedAt = 0;
  private zoom = 2;
  private appliedZoom = -1;
  private layoutRaf = 0;
  private ready = false;
  private queue: ServerMessage[] = [];

  // DOM diff signatures to prevent 20-40 Hz DOM thrashing.
  private statusSig = '';
  private rosterSig = '';
  private textsSig = '';

  // Classic Sierra command history (ArrowUp/ArrowDown + F3 repeat).
  private history: string[] = [];
  private historyIdx = -1;
  private historyDraft = '';

  private root = el<HTMLDivElement>('div', { id: 'agi' });
  private menubar = el<HTMLDivElement>('div', { id: 'agi-menubar' });
  private statusBar = el<HTMLDivElement>('div', { id: 'agi-status' });
  private roster = el<HTMLDivElement>('div', { id: 'agi-roster' });
  private keys = el<HTMLDivElement>('div', { id: 'agi-keys' });
  private stage = el<HTMLDivElement>('div', { id: 'stage' });
  private texts = el<HTMLDivElement>('div', { id: 'agi-texts' });
  private modalBox = el<HTMLDivElement>('div', { id: 'dialogue' });
  private chatlog = el<HTMLDivElement>('div', { id: 'chatlog' });
  private cmdInput = el<HTMLInputElement>('input', { id: 'agi-cmd', placeholder: 'Type a command: look, open door, talk to bartender…', maxLength: 120, autocomplete: 'off' });
  private chatInput = el<HTMLInputElement>('input', { id: 'agi-chat', placeholder: 'Chat with your friends (Enter)', maxLength: 200, autocomplete: 'off' });
  private claimBtn = el<HTMLButtonElement>('button', { type: 'button', textContent: '★ Drive Larry', className: 'claim', title: 'Take control of Larry to interact with doors and objects' });
  private pressed = new Set<string>();
  private lastDir = 0;
  private banner = el<HTMLDivElement>('div', { id: 'agi-banner' });
  private loader = el<HTMLDivElement>('div', { id: 'agi-loader' });
  private loaderBar = el<HTMLDivElement>('div', { className: 'fill' });
  private loaderMsg = el<HTMLDivElement>('div', { className: 'msg' });
  private loadRoom = -1;
  private loadStart = 0;
  private loadShown = 0;
  private loadTimer = 0;

  constructor(private net: Net, private synth: Synth, private me: string, chat: ChatEntry[], private wantedName?: string) {
    this.net.onMessage = (m) => this.handle(m);
    this.net.onClose = () => {
      if (!this.terminalError) void this.reconnect();
    };
    for (const c of chat) this.addChat(c);
  }

  async start(): Promise<void> {
    const app = new Application();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    await app.init({ width: DISP_W, height: DISP_H, background: 0x000000, antialias: false, resolution: dpr, autoDensity: true, preference: 'webgl' });
    this.scene = new AgiScene(app);
    this.scene.names = this.names;
    this.buildDom(app.canvas);
    this.layout();
    window.addEventListener('resize', () => this.scheduleLayout());
    window.addEventListener('orientationchange', () => setTimeout(() => this.scheduleLayout(), 150));
    window.visualViewport?.addEventListener('resize', () => this.scheduleLayout());
    window.addEventListener('keydown', (e) => this.keydown(e));
    window.addEventListener('keyup', (e) => this.keyup(e));
    window.addEventListener('blur', () => { if (this.pressed.size) { this.pressed.clear(); this.sendDir(); } });
    app.canvas.addEventListener('pointerdown', (e) => this.click(e));
    (window as unknown as { __agi: unknown }).__agi = this; // for debugging in the console
    this.ready = true;
    for (const m of this.queue.splice(0)) this.handle(m);
  }

  // ---- DOM ---------------------------------------------------------------------------------------

  private buildDom(canvas: HTMLCanvasElement): void {
    const app = document.getElementById('app')!;
    app.replaceChildren(this.root);
    const verbs = el<HTMLDivElement>('div', { id: 'agi-verbs' });
    const verb = (label: string, text: string, send: boolean) => {
      const b = el<HTMLButtonElement>('button', { type: 'button', textContent: label });
      b.onclick = () => {
        this.synth.resume();
        if (send) this.sendCommand(text);
        else { this.cmdInput.value = text; this.cmdInput.focus(); }
      };
      verbs.append(b);
    };
    verb('Look around', 'look', true);
    verb('Look at', 'look at ', false);
    verb('Open', 'open ', false);
    verb('Get', 'get ', false);
    verb('Talk to', 'talk to ', false);
    verb('Use', 'use ', false);
    verb('Inventory', 'inventory', true);
    // Function keys (the casino uses F4/F6/F8): on-screen buttons for phones, which have none.
    for (const f of ['F4', 'F6', 'F8']) {
      const b = el<HTMLButtonElement>('button', { type: 'button', textContent: f, title: `Press ${f}` });
      b.onclick = () => { this.synth.resume(); if (this.modalId === null) this.net.send({ type: 'agi_key', ascii: 0, scan: FKEY_SCAN[f]! }); };
      verbs.append(b);
    }
    const mute = el<HTMLButtonElement>('button', { type: 'button', textContent: '♪ on', title: 'Toggle music' });
    mute.onclick = () => { this.synth.setMuted(!this.synth.muted); mute.textContent = this.synth.muted ? '♪ off' : '♪ on'; };
    mute.className = 'mute';
    this.claimBtn.onclick = () => {
      this.synth.resume();
      if (this.modalId === null || (this.modalOwnerLocked && this.modalOwner !== this.me)) {
        this.net.send({ type: 'agi_claim' });
      }
    };
    this.claimBtn.style.display = 'none';
    verbs.append(this.claimBtn, mute);

    this.cmdInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      this.synth.resume();
      if (e.key === 'Enter') {
        this.sendCommand(this.cmdInput.value);
        this.cmdInput.value = '';
        this.historyIdx = -1;
        this.historyDraft = '';
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (this.cmdInput.value) {
          this.cmdInput.value = '';
          this.historyIdx = -1;
        } else {
          this.cmdInput.blur();
        }
        return;
      }
      if (e.key === 'F3') {
        e.preventDefault();
        this.recallLastCommand();
        return;
      }
      if (FKEY_SCAN[e.key] !== undefined) {
        this.keydown(e);
        return;
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (this.history.length > 0) {
          e.preventDefault();
          this.browseHistory(e.key === 'ArrowUp' ? -1 : 1);
          return;
        }
        if (this.cmdInput.value === '') {
          e.preventDefault();
          this.keydown(e);
        }
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        // Only hijack horizontal arrows for walking when cmdInput is empty; otherwise let user edit text normally!
        if (this.cmdInput.value === '') {
          e.preventDefault();
          this.keydown(e);
        }
        return;
      }
    });
    this.cmdInput.addEventListener('keyup', (e) => { if (ARROW_DIR[e.key]) this.keyup(e); });

    this.chatInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      this.synth.resume();
      if (e.key === 'Enter' && this.chatInput.value.trim()) {
        this.net.send({ type: 'chat', text: this.chatInput.value });
        this.chatInput.value = '';
      } else if (e.key === 'Escape') {
        this.chatInput.blur();
      } else if (FKEY_SCAN[e.key] !== undefined) {
        this.keydown(e);
      }
    });

    // Keys for screens that wait for a keypress (the age quiz, "press any key", Y/N prompts): phones have no keyboard.
    const quickKeys: readonly [string, number, number][] = [
      ['A', 97, 0],
      ['B', 98, 0],
      ['C', 99, 0],
      ['D', 100, 0],
      ['Y', 121, 0],
      ['N', 110, 0],
      ['Enter ⏎', 13, 28],
      ['Esc', 27, 1],
    ];
    for (const [label, ascii, scan] of quickKeys) {
      const b = el<HTMLButtonElement>('button', { type: 'button', textContent: label });
      b.onclick = () => { this.synth.resume(); this.net.send({ type: 'agi_key', ascii, scan }); };
      this.keys.append(b);
    }
    this.keys.style.display = 'none';
    this.banner.style.display = 'none';
    this.loader.append(
      el('div', { className: 'title', textContent: 'Loading…' }),
      el('div', { className: 'bar' }, this.loaderBar),
      this.loaderMsg,
    );
    this.stage.append(canvas, this.texts, this.chatlog, this.modalBox, this.banner, this.loader);
    this.root.append(
      this.menubar,
      this.statusBar,
      this.stage,
      this.roster,
      this.keys,
      el<HTMLDivElement>('div', { id: 'agi-bar' }, verbs),
      el<HTMLDivElement>('div', { id: 'agi-inputs' }, this.cmdInput, this.chatInput),
    );
    this.modalBox.style.display = 'none';
  }

  private recallLastCommand(): void {
    if (!this.history.length || this.cmdInput.disabled) return;
    const last = this.history[this.history.length - 1]!;
    this.historyIdx = this.history.length - 1;
    this.cmdInput.value = last;
    this.cmdInput.focus();
    this.cmdInput.setSelectionRange(last.length, last.length);
  }

  private browseHistory(delta: -1 | 1): void {
    if (!this.history.length) return;
    if (this.historyIdx === -1) {
      if (delta === 1) return;
      this.historyDraft = this.cmdInput.value;
      this.historyIdx = this.history.length - 1;
    } else {
      const next = this.historyIdx + delta;
      if (next < 0) {
        this.historyIdx = 0;
      } else if (next >= this.history.length) {
        this.historyIdx = -1;
        this.cmdInput.value = this.historyDraft;
        this.cmdInput.setSelectionRange(this.historyDraft.length, this.historyDraft.length);
        return;
      } else {
        this.historyIdx = next;
      }
    }
    const val = this.history[this.historyIdx] ?? '';
    this.cmdInput.value = val;
    this.cmdInput.setSelectionRange(val.length, val.length);
  }

  private scheduleLayout(): void {
    if (this.layoutRaf) return;
    this.layoutRaf = requestAnimationFrame(() => {
      this.layoutRaf = 0;
      this.layout();
    });
  }

  /** Fit the 4:3 CRT picture to the screen: integer zoom when there is room (crisp pixels), fractional on phones. */
  private layout(): void {
    const vw = window.innerWidth;
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const pad = vw < 700 ? 8 : 24;
    // Base landscape side-by-side detection on window.innerHeight (NOT keyboard-shrunk visualViewport.height!).
    const side = window.innerHeight < 500 && vw > window.innerHeight;
    const compact = vw < 700 && !side;
    const fit = (uiHeight: number): number => {
      let z = side
        ? Math.min((vw * 0.6) / DISP_W, (vh - 44) / DISP_H)
        : Math.min((vw - 2 * pad) / DISP_W, (vh - uiHeight) / DISP_H);
      z = z >= 2 ? Math.floor(z) : Math.max(0.75, z);
      return Math.floor(DISP_W * z) / DISP_W; // whole-pixel width
    };
    const sizeDom = (z: number) => {
      this.zoom = z;
      this.stage.style.width = `${Math.round(DISP_W * z)}px`;
      this.stage.style.height = `${Math.round(DISP_H * z)}px`;
      this.root.style.width = side ? '100%' : `${Math.round(DISP_W * z)}px`;
    };
    this.root.classList.toggle('side', side);
    this.root.classList.toggle('compact', compact || side);
    // Dialogs sit beside/below the picture on small screens instead of covering it.
    const inline = compact || side;
    if (inline && this.modalBox.parentElement !== this.root) this.root.insertBefore(this.modalBox, this.stage.nextSibling);
    if (!inline && this.modalBox.parentElement !== this.stage) this.stage.append(this.modalBox);

    // Measure chrome height using DOM sizing first, then call scene.setZoom at most ONCE when zoom actually changed.
    let z = fit(this.zoom ? Math.max(120, this.root.offsetHeight - this.stage.offsetHeight) : 190);
    sizeDom(z);
    if (!side) {
      const ui = this.root.offsetHeight - this.stage.offsetHeight;
      if (ui > 0) {
        const z2 = fit(ui + 8);
        if (z2 !== z) {
          z = z2;
          sizeDom(z);
        }
      }
    }
    if (z !== this.appliedZoom) {
      this.appliedZoom = z;
      this.scene.setZoom(z);
    }
    this.renderTexts();
  }

  private sendCommand(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.history[this.history.length - 1] !== trimmed) {
      this.history.push(trimmed);
      if (this.history.length > MAX_HISTORY) this.history.shift();
    }
    this.historyIdx = -1;
    this.net.send({ type: 'agi_cmd', text: trimmed });
  }

  /** Verification aid: render a sound with the real synth code into an offline buffer and return its samples. */
  async renderSoundOffline(n: number, seconds: number): Promise<{ sampleRate: number; samples: Float32Array }> {
    const r = await fetch(`/content/agi/snd/${n}.bin`);
    const snd = parseSound(new Uint8Array(await r.arrayBuffer()));
    if (!snd) throw new Error('sound did not parse');
    const sampleRate = 22050;
    const ctx = new OfflineAudioContext(1, Math.ceil(sampleRate * seconds), sampleRate);
    const master = ctx.createGain();
    master.gain.value = 0.5;
    master.connect(ctx.destination);
    scheduleSound(ctx, master, snd, 0, null);
    const buf = await ctx.startRendering();
    return { sampleRate, samples: buf.getChannelData(0) };
  }

  private showBanner(message: string, retry = false): void {
    this.banner.replaceChildren(el('span', { textContent: message }));
    if (retry) {
      const btn = el<HTMLButtonElement>('button', { type: 'button', textContent: 'Retry', className: 'retry' });
      btn.onclick = () => {
        this.terminalError = false;
        void this.reconnect(true);
      };
      this.banner.append(' ', btn);
    }
    this.banner.style.display = 'flex';
  }

  private hideBanner(): void {
    this.banner.style.display = 'none';
    this.banner.replaceChildren();
  }

  private reconnecting = false;
  private reconnectGen = 0;
  private terminalError = false;
  private async reconnect(immediate = false): Promise<void> {
    if (this.reconnecting && !immediate) return;
    const myGen = ++this.reconnectGen;
    this.reconnecting = true;
    this.terminalError = false;
    this.queue.length = 0;
    this.synth.stop();
    this.pressed.clear();
    this.lastDir = 0;
    this.showBanner('Connection lost. Reconnecting…');
    this.closeModal();
    for (let attempt = 0; ; attempt++) {
      if (myGen !== this.reconnectGen) return;
      if (!immediate || attempt > 0) {
        await new Promise((r) => setTimeout(r, Math.min(5000, 1000 + attempt * 500)));
        if (myGen !== this.reconnectGen) return;
      }
      try {
        await this.net.connect();
      } catch { continue; }
      if (myGen !== this.reconnectGen) return;
      let name = this.wantedName;
      if (!name) {
        try { name = localStorage.getItem('lsl.name') || undefined; } catch { /* storage unavailable */ }
      }
      this.net.send({ type: 'hello', name });
      this.reconnecting = false;
      return;
    }
  }

  // ---- server messages -----------------------------------------------------------------------------

  private handle(m: ServerMessage): void {
    // The server sends the picture right after the welcome, before the renderer has finished starting.
    if (!this.ready) { this.queue.push(m); return; }
    switch (m.type) {
      case 'agi_welcome':
        this.me = m.playerId;
        this.terminalError = false;
        this.pressed.clear();
        this.lastDir = 0;
        this.statusSig = '';
        this.rosterSig = '';
        this.textsSig = '';
        this.closeModal();
        for (const k of Object.keys(this.names)) delete this.names[k];
        this.hideBanner();
        break;
      case 'welcome':
        // Server restarted into a different engine mode: reload to switch cleanly.
        location.reload();
        break;
      case 'agi_pic': {
        try {
          const { visual, priority } = decodePicBuffers(b64(m.packed));
          this.scene.setPicture(visual, priority, m.version);
        } catch {
          console.warn('dropped malformed agi_pic');
        }
        break;
      }
      case 'agi_frame': this.onFrame(m.frame); break;
      case 'agi_modal': this.openModal(m.mid, m.modal, m.owner); break;
      case 'agi_modal_close': if (this.modalId === m.mid) this.closeModal(); break;
      case 'agi_sound': void this.synth.play(m.n); break;
      case 'agi_shake': this.shake(m.n); break;
      case 'agi_players':
        Object.assign(this.names, m.players);
        for (const k of Object.keys(this.names)) if (!(k in m.players)) delete this.names[k];
        this.renderRoster();
        break;
      case 'chat': {
        this.addChat(m.entry);
        if (m.entry.id !== 'sys') this.scene.showBubble(m.entry.id, m.entry.text);
        break;
      }
      case 'error':
        this.reconnectGen++;
        this.reconnecting = false;
        this.terminalError = true;
        this.showBanner(m.message || 'Server error.', true);
        break;
      default: break;
    }
  }

  private onFrame(f: AgiFrame): void {
    this.frame = f;
    if (f.room !== this.loadRoom) this.beginLoading(f.room);
    this.synth.setGameSoundOn(f.soundOn);
    this.scene.setRoom(f.room, f.picVersion);
    this.scene.update(f);

    const isLarry = f.egoOwner === this.me;
    const owner = f.egoOwner ? this.names[f.egoOwner] ?? '' : '';
    const statusSig = `${f.statusLine ? 1 : 0}|${f.score}|${f.maxScore}|${isLarry ? 1 : 0}|${owner}`;
    if (statusSig !== this.statusSig) {
      this.statusSig = statusSig;
      this.statusBar.style.visibility = f.statusLine ? 'visible' : 'hidden';
      this.statusBar.replaceChildren(
        el('span', { textContent: `Score: ${f.score} of ${f.maxScore}` }),
        el('span', {
          className: isLarry ? 'who driving' : 'who',
          textContent: isLarry ? '★ You are Larry' : owner ? `Larry: ${owner} (you are a ghost)` : '',
        }),
      );
    }

    const claimDisplay = !isLarry && f.egoOwner !== null ? '' : 'none';
    if (this.claimBtn.style.display !== claimDisplay) this.claimBtn.style.display = claimDisplay;
    const modalOpen = this.modalId !== null;
    const claimDisabled = modalOpen && !(this.modalOwnerLocked && this.modalOwner !== this.me);
    if (this.claimBtn.disabled !== claimDisabled) this.claimBtn.disabled = claimDisabled;
    const cmdDisabled = !f.accept || modalOpen;
    if (this.cmdInput.disabled !== cmdDisabled) this.cmdInput.disabled = cmdDisabled;
    const keysDisplay = !f.accept && !modalOpen ? 'flex' : 'none';
    if (this.keys.style.display !== keysDisplay) this.keys.style.display = keysDisplay;

    this.renderRoster();
    if (f.menus !== undefined) this.renderMenus(f.menus);
    this.renderTexts();
  }

  // ---- room loading ---------------------------------------------------------------------------

  /** A room change makes the client fetch the new room's sprites; cover the stall with a Sierra-style loading bar. */
  private beginLoading(room: number): void {
    this.loadRoom = room;
    this.loadStart = performance.now();
    this.scene.resetViewProgress();
    this.loadShown = 0;
    window.clearInterval(this.loadTimer);
    this.loadTimer = window.setInterval(() => this.pollLoading(), 50);
  }

  private pollLoading(): void {
    const now = performance.now(), t = now - this.loadStart;
    const { done, total } = this.scene.viewProgress();
    const finished = done >= total;
    if (finished && t > 120) { // quick (cached) rooms never flash the overlay
      window.clearInterval(this.loadTimer);
      this.loadTimer = 0;
      if (this.loader.style.display !== 'flex') return;
      this.loaderBar.style.width = '100%';
      window.setTimeout(() => { if (!this.loadTimer) this.loader.style.display = 'none'; }, 180);
      return;
    }
    if (t < 250) return; // only bother the player when it is actually slow
    if (this.loader.style.display !== 'flex') {
      this.loader.style.display = 'flex';
      this.loaderMsg.textContent = LOAD_QUIPS[Math.floor(Math.random() * LOAD_QUIPS.length)]!;
    }
    // Real progress, plus a slow creep so the bar never looks stuck while a single big view downloads.
    const real = total ? done / total : 0;
    this.loadShown = Math.max(this.loadShown, Math.min(0.95, real * 0.9 + (1 - Math.exp(-t / 2500)) * 0.1));
    this.loaderBar.style.width = `${Math.round(this.loadShown * 20) * 5}%`; // chunky 5% steps, like EGA blocks
    if (Math.floor(t / 1800) !== Math.floor((t - 50) / 1800)) this.loaderMsg.textContent = LOAD_QUIPS[Math.floor(Math.random() * LOAD_QUIPS.length)]!;
  }

  /** shake.screen: jolt the picture n times. */
  private shake(n: number): void {
    const s = this.stage;
    const times = Math.max(1, Math.min(12, n || 4));
    let i = 0;
    const tick = () => {
      s.style.transform = i >= times * 2 ? '' : `translate(${(i % 2 ? -1 : 1) * 6}px, ${(i % 3 ? 3 : -3)}px)`;
      if (i++ < times * 2) setTimeout(tick, 45);
    };
    tick();
  }

  private renderRoster(): void {
    const owner = this.frame?.egoOwner ?? null;
    const entries = Object.entries(this.names);
    const parts = entries.map(([id, name]) => `${name}${id === this.me ? ' (you)' : ''}${id === owner ? ' ★ Larry' : ''}`);
    const hint = owner && owner !== this.me
      ? 'Only ★ Larry can walk through doors — click "★ Drive Larry" or type a command to take over.'
      : 'Type a command to act, or walk around with arrow keys / click.';
    const text = `In this game (${entries.length}): ${parts.join(' · ') || '—'}. ${hint}`;
    if (text === this.rosterSig) return;
    this.rosterSig = text;
    this.roster.textContent = text;
  }

  private renderMenus(menus: NonNullable<AgiFrame['menus']>): void {
    const sig = JSON.stringify(menus);
    if (this.menubar.dataset['sig'] === sig) return;
    this.menubar.dataset['sig'] = sig;
    // Menubar is intentionally hidden via CSS (#agi-menubar { display: none !important; }); skip DOM churn while hidden.
    if (getComputedStyle(this.menubar).display === 'none') return;
    this.menubar.replaceChildren(
      ...menus.map((menu) => {
        const items = el<HTMLDivElement>('div', { className: 'menu-items' });
        for (const it of menu.items) {
          if (/^-+$/.test(it.text.trim())) { items.append(el('hr')); continue; }
          const [label, hint] = it.text.trim().split(/\s{2,}/);
          const b = el<HTMLButtonElement>('button', { type: 'button', disabled: !it.enabled }, label ?? '', ...(hint ? [el('span', { className: 'key', textContent: hint.replace(/[<>]/g, '') })] : []));
          b.onclick = () => this.net.send({ type: 'agi_menu', controller: it.controller });
          items.append(b);
        }
        return el<HTMLDivElement>('div', { className: 'menu' }, el('span', { textContent: menu.title.trim() }), items);
      }),
    );
  }

  private renderTexts(): void {
    const f = this.frame;
    if (!f) return;
    const z = this.zoom;
    const visible = f.texts.filter((t) => (f.textMode ? true : t.row >= 1 && t.row <= 21));
    const sig = `${z}|${f.textMode ? 1 : 0}|${visible.map((t) => `${t.row},${t.col},${t.fg},${t.bg},${t.text}`).join('\u0001')}`;
    if (sig === this.textsSig) return;
    this.textsSig = sig;

    const stageW = Math.round(DISP_W * z);
    const stageH = Math.round(DISP_H * z);
    const colW = stageW / 40;
    const rowH = f.textMode ? stageH / 25 : stageH / 21;
    const fontSize = Math.max(8, Math.floor(Math.min(rowH * 0.88, colW / 0.62)));
    const letterSpacing = Math.max(0, colW - fontSize * 0.65);

    this.texts.style.background = f.textMode ? '#000' : 'transparent';
    this.texts.style.fontSize = `${fontSize}px`;
    this.texts.style.lineHeight = `${rowH}px`;
    this.texts.style.letterSpacing = `${letterSpacing.toFixed(2)}px`;
    this.texts.replaceChildren(
      ...visible.map((t) => {
        const span = el<HTMLSpanElement>('span', { textContent: t.text });
        span.style.left = `${(t.col * colW).toFixed(1)}px`;
        span.style.top = `${((f.textMode ? t.row : t.row - 1) * rowH).toFixed(1)}px`;
        span.style.color = rgb(t.fg);
        span.style.background = t.bg === 0 ? 'transparent' : rgb(t.bg);
        return span;
      }),
    );
  }

  private addChat(e: ChatEntry): void {
    const isSys = e.id === 'sys';
    const row = isSys
      ? el<HTMLDivElement>('div', { className: 'sys' }, el('span', { className: 'sys-tag', textContent: '★ ' }), e.text)
      : el<HTMLDivElement>('div', {}, el('b', { textContent: `${e.name}: ` }), e.text);
    this.chatlog.append(row);
    while (this.chatlog.children.length > 6) this.chatlog.firstElementChild?.remove();
    setTimeout(() => row.remove(), 20000);
  }

  // ---- dialogs -----------------------------------------------------------------------------------------

  private openModal(mid: number, modal: AgiModal, owner: string | null): void {
    this.modalId = mid;
    this.modalKind = modal.kind;
    this.modalOwnerLocked = modal.kind === 'string' || modal.kind === 'number' || (modal.kind === 'inventory' && modal.select);
    this.modalOwner = owner;
    this.modalOpenedAt = performance.now();
    this.pressed.clear();
    this.lastDir = 0;
    this.cmdInput.disabled = true;
    this.claimBtn.disabled = !(this.modalOwnerLocked && owner !== this.me);
    const box = this.modalBox;
    const ack = (value?: string | number) => this.net.send({ type: 'agi_ack', mid, value });
    const canDismiss = () => performance.now() - this.modalOpenedAt >= MODAL_DEBOUNCE_MS;
    box.replaceChildren();
    const body = el<HTMLDivElement>('div', { className: 'text' });
    box.append(body);
    const hint = (t: string) => box.append(el('div', { className: 'hint', textContent: t }));
    switch (modal.kind) {
      case 'print':
      case 'message':
        body.textContent = modal.text;
        hint('Press Enter, Esc, or click to continue');
        box.onclick = () => { if (canDismiss()) ack(); };
        break;
      case 'showobj': {
        body.classList.add('showobj');
        const img = el<HTMLImageElement>('img', { className: 'obj', alt: modal.name });
        void viewCelDataUrl(modal.view, 0, 0).then((url) => { img.src = url; });
        body.append(img, el('div', { textContent: `${modal.name}\n${modal.desc}` }));
        hint('Press Enter, Esc, or click to continue');
        box.onclick = () => { if (canDismiss()) ack(); };
        break;
      }
      case 'inventory': {
        body.textContent = modal.select ? 'Select an item:' : 'You are carrying:';
        const list = el<HTMLDivElement>('div', { className: 'choices' });
        const canSelect = modal.select && (!owner || owner === this.me);
        if (!modal.items.length) list.append(el('div', { textContent: '(nothing)' }));
        for (const it of modal.items) {
          if (canSelect) {
            const b = el<HTMLButtonElement>('button', { type: 'button', textContent: it.name });
            b.onclick = (e) => { e.stopPropagation(); ack(it.id); };
            list.append(b);
          } else list.append(el('div', { textContent: `• ${it.name}` }));
        }
        box.append(list);
        hint(
          modal.select
            ? canSelect
              ? 'Click an item or press Escape to cancel'
              : `Waiting for ${this.names[owner!] ?? 'the other player'}…`
            : 'Press Enter, Esc, or click to continue',
        );
        box.onclick = modal.select ? null : () => { if (canDismiss()) ack(); };
        break;
      }
      case 'string':
      case 'number': {
        body.textContent = modal.prompt;
        box.onclick = null;
        if (owner && owner !== this.me) { hint(`Waiting for ${this.names[owner] ?? 'the other player'}…`); break; }
        const input = el<HTMLInputElement>('input', { className: 'prompt', type: modal.kind === 'number' ? 'number' : 'text', autocomplete: 'off' });
        if (modal.kind === 'string') input.maxLength = modal.len;
        const submit = el<HTMLButtonElement>('button', { type: 'button', textContent: 'Submit', className: 'prompt-submit' });
        submit.onclick = (e) => { e.stopPropagation(); ack(input.value); };
        input.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') ack(input.value);
        });
        const row = el<HTMLDivElement>('div', { className: 'prompt-row' }, input, submit);
        box.append(row);
        queueMicrotask(() => input.focus());
        hint('Type your answer and press Enter or Submit');
        break;
      }
    }
    box.style.display = 'block';
  }

  private closeModal(): void {
    this.modalId = null;
    this.modalKind = null;
    this.modalOwnerLocked = false;
    this.modalOwner = null;
    this.modalBox.style.display = 'none';
    this.modalBox.onclick = null;
    this.claimBtn.disabled = false;
    this.cmdInput.disabled = !(this.frame?.accept ?? true);
  }

  // ---- input ---------------------------------------------------------------------------------------------

  private keydown(e: KeyboardEvent): void {
    this.synth.resume();
    if (this.modalId !== null) {
      if (this.modalKind === 'string' || this.modalKind === 'number') return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this.net.send({ type: 'agi_ack', mid: this.modalId, ...(this.modalKind === 'inventory' ? { value: 255 } : {}) });
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (performance.now() - this.modalOpenedAt >= MODAL_DEBOUNCE_MS) {
          this.net.send({ type: 'agi_ack', mid: this.modalId });
        }
      }
      return;
    }
    if (ARROW_DIR[e.key]) {
      e.preventDefault();
      if (!this.pressed.has(e.key)) { this.pressed.add(e.key); this.sendDir(); }
      return;
    }
    if (e.key === 'F3' && this.frame?.accept && this.history.length > 0) {
      e.preventDefault();
      this.recallLastCommand();
      return;
    }
    const scan = FKEY_SCAN[e.key];
    if (scan !== undefined) { e.preventDefault(); this.net.send({ type: 'agi_key', ascii: 0, scan }); return; }
    if (e.key === 'Escape') { this.net.send({ type: 'agi_key', ascii: 27, scan: 1 }); return; }
    const typing = document.activeElement === this.cmdInput || document.activeElement === this.chatInput;
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;

    // In normal command-accept mode, printable keys focus cmdInput without dual-firing agi_key.
    if (this.frame?.accept && !this.cmdInput.disabled && e.key.length === 1 && e.key !== ' ') {
      this.cmdInput.focus();
      return;
    }
    // "Press any key" / quiz screens (or Enter/Space): forward the key directly to the interpreter.
    const ascii = e.key === 'Enter' ? 13 : e.key === ' ' ? 32 : e.key.length === 1 ? e.key.charCodeAt(0) : 0;
    if (ascii) this.net.send({ type: 'agi_key', ascii, scan: 0 });
  }

  private keyup(e: KeyboardEvent): void {
    if (this.pressed.delete(e.key)) this.sendDir();
  }

  private sendDir(): void {
    let dx = 0, dy = 0;
    for (const k of this.pressed) { dx += ARROW_DIR[k]![0]; dy += ARROW_DIR[k]![1]; }
    const d = DIR_OF(Math.sign(dx), Math.sign(dy));
    if (d !== this.lastDir) { this.lastDir = d; this.net.send({ type: 'agi_dir', dir: d }); }
  }

  private click(e: PointerEvent): void {
    this.synth.resume();
    if (document.activeElement === this.cmdInput || document.activeElement === this.chatInput) {
      (document.activeElement as HTMLElement).blur();
    }
    if (this.modalId !== null) return;
    const r = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
    const [nx, ny] = this.scene.clientToNative(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
    this.net.send({ type: 'agi_goto', x: nx / 2, y: ny });
  }
}
