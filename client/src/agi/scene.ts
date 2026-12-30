// Renders the AGI game state: the picture, animated objects (depth-sorted by AGI priority), avatars of
// the other players, and the HD-2D treatment (lights, depth parallax/DoF, rim lighting, dust motes, vignette).
import { Application, Color, Container, Graphics, Rectangle, Sprite, Text, Texture } from 'pixi.js';
import { inheritedPriority, PIC_H, PIC_W, pictureToRGBA, priorityFromY, priorityStartY } from '../../../shared/agi/picture';
import type { AgiFrame } from '../../../shared/agi/protocol';
import { loadAgiView, pixelTexture, type AgiFrameTex } from '../content';
import { buildLights, depthTexture, dotTexture, makeDepthFx, shadowTexture, shaftTexture, vignetteTexture, type DepthFx, type LightLayers } from '../fx';
import { lightingFor, type RoomLighting } from './lighting';

const W = PIC_W * 2;
const H = PIC_H;
/** Authentic 4:3 CRT pixel aspect ratio for Sierra AGI's 320x168 (1:1.2 PAR -> 320x202 display). */
export const ASPECT_Y = 1.2;
export const DISP_W = W;
export const DISP_H = Math.round(H * ASPECT_Y);

const DPR = Math.min(window.devicePixelRatio || 1, 3);
const BUBBLE_MS = 4000;
const FONT = 'ui-monospace, Menlo, monospace';
const FLAT = new URLSearchParams(location.search).has('flat'); // ?flat turns the 2.5D effects off
const KEYSTONE = FLAT ? 0 : 0.035;
const PARALLAX_X = 2.5 / W; // max camera shift in normalized viewport units
const PARALLAX_Y = 1.2 / H;
const MOTES = 34;
const TELEPORT_DIST = 14;

interface LightInfo { x: number; y: number; radius: number; rgb: [number, number, number]; tint: number; power: number }
interface Decor { shadow: Sprite; rim: Sprite }
interface Mote { s: Sprite; x: number; y: number; vx: number; vy: number; phase: number; base: number }
interface Bubble { box: Container; until: number }

interface ObjState {
  id: number;
  sprite: Sprite;
  frame: AgiFrameTex;
  tx: number;
  ty: number;
  rx: number;
  ry: number;
  pri: number;
  walker: boolean;
}

interface AvatarState {
  id: string;
  name: string;
  sprite: Sprite;
  label: Text;
  frame: AgiFrameTex;
  tx: number;
  ty: number;
  rx: number;
  ry: number;
}

export class AgiScene {
  readonly app: Application;
  private root = new Container();
  private world = new Container();
  private actorLayer = new Container();
  private overlay = new Container();
  private vignette = new Sprite(vignetteTexture());
  private fx: DepthFx = makeDepthFx();
  private bg = new Sprite();
  private priSprites: Sprite[] = [];
  private lights: LightLayers | null = null;
  private objStates = new Map<number, ObjState>();
  private avatarStates = new Map<string, AvatarState>();
  private egoLabel: Text;
  private bubbles = new Map<string, Bubble>();
  private views = new Map<number, AgiFrameTex[][] | null>();
  private loading = new Set<number>();
  private viewsAsked = 0;
  private viewsDone = 0;

  private litRoom = -999;
  private picVersion = -1;
  private needsPicRelight = false;
  private lastVisual: Uint8Array | null = null;
  private lighting: RoomLighting = { ambient: '#d6cec6', lights: [], scene: true };
  private lightInfo: LightInfo[] = [];
  private decor = new Map<string, Decor>();
  private motes: Mote[] = [];
  private moteLayer = new Container();
  private shafts: { s: Sprite; base: number; phase: number }[] = [];
  private depthTex: Texture | null = null;

  private lastFrame: AgiFrame | null = null;
  private lastFrameRoom = -999;
  private lastPicVersion = -1;
  private fxBypassed = FLAT;
  private activeKeystone = KEYSTONE;

  // Camera for the parallax: target follows the pointer and the player, the current value eases toward it.
  private pointer = { x: 0, y: 0 };
  private egoNorm = 0;
  private cam = { x: 0, y: 0 };
  private focus = 0.6;
  private focusTarget = 0.6;

  zoom = 2;
  private canvasW = DISP_W * 2;
  private canvasH = DISP_H * 2;
  /** Native position (320x168 pixels) of each player's head, for bubbles & labels. */
  private heads = new Map<string, { x: number; y: number }>();
  ownerId: string | null = null;
  names: Record<string, string> = {};

  constructor(app: Application) {
    this.app = app;
    this.actorLayer.sortableChildren = true;
    this.world.addChild(this.bg, this.actorLayer);
    this.root.addChild(this.world);
    this.root.filters = [this.fx.filter];
    this.fx.setKeystone(KEYSTONE);
    this.fx.setEnabled(!FLAT);
    this.vignette.alpha = 0.3;
    this.vignette.eventMode = 'none';
    this.overlay.eventMode = 'none';
    this.egoLabel = new Text({
      text: '',
      style: { fontFamily: FONT, fontSize: 12, fontWeight: 'bold', fill: 0xffd86b, stroke: { color: 0x000000, width: 3 } },
      resolution: DPR,
    });
    this.egoLabel.anchor.set(0.5, 1);
    this.overlay.addChild(this.egoLabel);
    app.stage.addChild(this.root, this.vignette, this.overlay);
    window.addEventListener('pointermove', (e) => {
      const r = app.canvas.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      this.pointer.x = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (r.width / 2)));
      this.pointer.y = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / (r.height / 2)));
    });
    app.ticker.add((t) => {
      this.tickFx(t.deltaTime);
      this.tickBubbles();
    });
    this.setZoom(2);
  }

  setZoom(zoom: number): void {
    this.zoom = zoom;
    this.canvasW = Math.round(DISP_W * zoom);
    this.canvasH = Math.round(DISP_H * zoom);
    this.app.renderer.resize(this.canvasW, this.canvasH);
    this.world.scale.set(this.canvasW / W, this.canvasH / H);
    this.root.filterArea = new Rectangle(0, 0, this.canvasW, this.canvasH);
    // PixiJS v8 uInputSize.zw is 1 / logicalSize, so blur radius is in logical CSS pixels (NOT * DPR).
    this.fx.setBlurTexels(1.4 * zoom);
    this.vignette.width = this.canvasW;
    this.vignette.height = this.canvasH;
    this.syncOverlayPositions();
  }

  /** Project a world-space point (320x168) to overlay screen coordinates accounting for 4:3 CRT aspect and keystone. */
  private toOverlay(nx: number, ny: number): [number, number] {
    const u = nx / W;
    const v = ny / H;
    const su = 0.5 + (u - 0.5) * (1 + this.activeKeystone * v);
    return [su * this.canvasW, v * this.canvasH];
  }

  /** Undo the shader's keystone so a native-space pointer position maps back to picture coordinates (0..W, 0..H). */
  unwarp(nx: number, ny: number): [number, number] {
    const u = nx / W;
    const v = ny / H;
    return [(0.5 + (u - 0.5) / (1 + this.activeKeystone * v)) * W, ny];
  }

  /** Convert canvas client-offset pixels (accounting for 4:3 CRT aspect & keystone) to native 320x168 coordinates. */
  clientToNative(offsetX: number, offsetY: number, rectW: number, rectH: number): [number, number] {
    if (rectW <= 0 || rectH <= 0) return [0, 0];
    const nx = Math.max(0, Math.min(W, (offsetX / rectW) * W));
    const ny = Math.max(0, Math.min(H, (offsetY / rectH) * H));
    return this.unwarp(nx, ny);
  }

  // ---- picture ---------------------------------------------------------------------------

  setPicture(visual: Uint8Array, priority: Uint8Array, version?: number): void {
    this.lastVisual = visual;
    if (version !== undefined) this.picVersion = version;
    this.depthTex?.destroy(true);
    this.depthTex = depthTexture(priority, PIC_W, PIC_H, priorityStartY);
    this.fx.setDepth(this.depthTex);

    const rgba = pictureToRGBA(visual);
    const bgCanvas = document.createElement('canvas');
    bgCanvas.width = W;
    bgCanvas.height = H;
    bgCanvas.getContext('2d')!.putImageData(new ImageData(rgba, W, H), 0, 0);
    if (this.bg.texture && this.bg.texture !== Texture.EMPTY) {
      this.bg.texture.destroy(true);
    }
    this.bg.texture = pixelTexture(Texture.from(bgCanvas));

    for (const s of this.priSprites) s.destroy({ texture: true, textureSource: true });
    this.priSprites = [];

    // Compute inherited priority per pixel (so control pixels 0..3 inside foreground objects occlude actors)
    // and crop each priority band 5..15 to its tight non-empty bounding box.
    const effPri = new Uint8Array(PIC_W * PIC_H);
    const minX = new Int16Array(16).fill(PIC_W);
    const minY = new Int16Array(16).fill(PIC_H);
    const maxX = new Int16Array(16).fill(-1);
    const maxY = new Int16Array(16).fill(-1);

    for (let y = 0; y < PIC_H; y++) {
      for (let x = 0; x < PIC_W; x++) {
        const q = inheritedPriority(priority, x, y);
        effPri[y * PIC_W + x] = q;
        if (q >= 5 && q <= 15) {
          if (x < minX[q]!) minX[q] = x;
          if (x > maxX[q]!) maxX[q] = x;
          if (y < minY[q]!) minY[q] = y;
          if (y > maxY[q]!) maxY[q] = y;
        }
      }
    }

    for (let q = 5; q <= 15; q++) {
      const x0 = minX[q]!, x1 = maxX[q]!, y0 = minY[q]!, y1 = maxY[q]!;
      if (x1 < x0 || y1 < y0) continue;
      const bw = (x1 - x0 + 1) * 2;
      const bh = y1 - y0 + 1;
      const img = new ImageData(bw, bh);
      const dst = img.data;
      for (let y = y0; y <= y1; y++) {
        const dy = y - y0;
        for (let x = x0; x <= x1; x++) {
          if (effPri[y * PIC_W + x] !== q) continue;
          const so = (y * W + x * 2) * 4;
          const doff = (dy * bw + (x - x0) * 2) * 4;
          dst[doff] = rgba[so]!;
          dst[doff + 1] = rgba[so + 1]!;
          dst[doff + 2] = rgba[so + 2]!;
          dst[doff + 3] = 255;
          dst[doff + 4] = rgba[so + 4]!;
          dst[doff + 5] = rgba[so + 5]!;
          dst[doff + 6] = rgba[so + 6]!;
          dst[doff + 7] = 255;
        }
      }
      const c = document.createElement('canvas');
      c.width = bw;
      c.height = bh;
      c.getContext('2d')!.putImageData(img, 0, 0);
      const sp = new Sprite(pixelTexture(Texture.from(c)));
      sp.position.set(x0 * 2, y0);
      sp.zIndex = priorityStartY(q) - 0.5;
      sp.eventMode = 'none';
      this.actorLayer.addChild(sp);
      this.priSprites.push(sp);
    }

    // Only relight when a new room was waiting for its first picture (not on same-room overlay.pic / add.to.pic).
    if ((this.needsPicRelight || this.lights === null) && this.litRoom !== -999) {
      this.needsPicRelight = false;
      this.rebuildLighting(this.litRoom);
    }
  }

  setRoom(room: number, expectedPicVersion?: number): void {
    if (room === this.litRoom) return;
    this.litRoom = room;
    // If setRoom arrived before the new room's agi_pic, relight once when that picture lands.
    this.needsPicRelight = expectedPicVersion !== undefined ? this.picVersion !== expectedPicVersion : !this.lastVisual;
    this.rebuildLighting(room);
  }

  private rebuildLighting(room: number): void {
    this.lights?.dispose();
    const l = lightingFor(room, this.lastVisual ?? undefined);
    this.lighting = l;
    this.lights = buildLights(this.app.renderer, { size: [W, H], ambient: l.ambient, lights: l.lights });
    this.lights.multiply.visible = !this.fxBypassed;
    this.lights.glow.visible = !this.fxBypassed;
    this.world.addChild(this.lights.multiply, this.lights.glow, this.moteLayer);
    this.lightInfo = l.lights.map((li) => {
      const c = new Color(li.color);
      return { x: li.x, y: li.y, radius: li.radius, rgb: [c.red, c.green, c.blue], tint: c.toNumber(), power: c.alpha };
    });
    const a = new Color(l.ambient);
    const lift = (v: number) => Math.min(1, v * 0.55 + 0.45);
    this.fx.setFog([lift(a.red), lift(a.green * 1.02), lift(a.blue * 1.06)], FLAT || !l.scene ? 0 : 0.16);
    this.buildAtmosphere();
    if (this.lastFrame) this.applyFxBypass(this.lastFrame);
  }

  private applyFxBypass(f: AgiFrame): void {
    const bypass = FLAT || f.textMode || !this.lighting.scene || (f.objs.length === 0 && !f.accept);
    if (bypass === this.fxBypassed) return;
    this.fxBypassed = bypass;
    this.activeKeystone = bypass ? 0 : KEYSTONE;
    this.fx.setEnabled(!bypass);
    this.fx.setKeystone(this.activeKeystone);
    this.vignette.visible = !bypass;
    this.moteLayer.visible = !bypass;
    if (this.lights) {
      this.lights.multiply.visible = !bypass;
      this.lights.glow.visible = !bypass;
    }
    this.syncOverlayPositions();
  }

  /** Dust motes drifting around the lights, plus a faint light shaft under each hanging lamp. */
  private buildAtmosphere(): void {
    for (const c of this.moteLayer.removeChildren()) c.destroy();
    this.motes = [];
    this.shafts = [];
    if (FLAT || !this.lighting.scene) return;
    for (const li of this.lightInfo) {
      if (li.y > 112 || li.radius < 50) continue;
      const s = new Sprite(shaftTexture());
      s.anchor.set(0.5, 0);
      s.position.set(li.x, li.y);
      s.width = li.radius * 0.8;
      s.height = li.radius * 1.5;
      s.skew.x = -0.3;
      s.tint = li.tint;
      s.blendMode = 'add';
      s.eventMode = 'none';
      this.moteLayer.addChild(s);
      this.shafts.push({ s, base: Math.min(0.22, li.power * 0.4), phase: Math.random() * 6.28 });
    }
    for (let i = 0; i < MOTES; i++) {
      const li = this.lightInfo.length && Math.random() < 0.7 ? this.lightInfo[(Math.random() * this.lightInfo.length) | 0]! : null;
      const x = li ? li.x + (Math.random() - 0.5) * li.radius * 1.6 : Math.random() * W;
      const y = li ? li.y + (Math.random() - 0.3) * li.radius * 1.4 : Math.random() * H;
      const s = new Sprite(dotTexture());
      s.anchor.set(0.5);
      s.width = s.height = 1.5 + Math.random() * 2;
      s.blendMode = 'add';
      s.eventMode = 'none';
      if (li) s.tint = li.tint;
      this.moteLayer.addChild(s);
      this.motes.push({ s, x, y, vx: (Math.random() - 0.5) * 3, vy: -1 - Math.random() * 3, phase: Math.random() * 6.28, base: 0.25 + Math.random() * 0.4 });
    }
  }

  private tickFx(dt: number): void {
    const dtSec = Math.min(0.1, dt / 60);
    // Smooth 60-120fps interpolation of actor & avatar positions between 10-20 Hz server ticks.
    const interp = 1 - Math.exp(-dtSec * 24);
    this.heads.clear();

    for (const st of this.objStates.values()) {
      const dx = st.tx - st.rx;
      const dy = st.ty - st.ry;
      if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) {
        st.rx = st.tx;
        st.ry = st.ty;
      } else {
        st.rx += dx * interp;
        st.ry += dy * interp;
      }
      this.applyObjRender(st);
    }

    for (const av of this.avatarStates.values()) {
      const dx = av.tx - av.rx;
      const dy = av.ty - av.ry;
      if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) {
        av.rx = av.tx;
        av.ry = av.ty;
      } else {
        av.rx += dx * interp;
        av.ry += dy * interp;
      }
      this.applyAvatarRender(av);
    }

    if (this.fxBypassed) return;

    const k = 1 - Math.pow(0.9, dt);
    const tx = 0.65 * this.pointer.x + 0.45 * this.egoNorm;
    const ty = 0.5 * this.pointer.y;
    this.cam.x += (tx - this.cam.x) * k * 0.4;
    this.cam.y += (ty - this.cam.y) * k * 0.4;
    this.fx.setParallax(-this.cam.x * PARALLAX_X, -this.cam.y * PARALLAX_Y);
    this.focus += (this.focusTarget - this.focus) * k * 0.3;
    this.fx.setFocus(this.focus);

    const t = performance.now() / 1000;
    for (const m of this.motes) {
      m.x += (m.vx + Math.sin(t * 0.7 + m.phase) * 2) * dtSec;
      m.y += m.vy * dtSec;
      if (m.y < -4 || m.x < -4 || m.x > W + 4) { m.y = H + 2; m.x = Math.random() * W; }
      m.s.position.set(m.x, m.y);
      m.s.alpha = m.base * (0.5 + 0.5 * Math.sin(t * 1.3 + m.phase));
    }
    for (const sh of this.shafts) sh.s.alpha = sh.base * (0.8 + 0.2 * Math.sin(t * 0.6 + sh.phase));
  }

  private syncOverlayPositions(): void {
    if (this.ownerId) {
      const head = this.heads.get(this.ownerId);
      if (head) {
        const [sx, sy] = this.toOverlay(head.x, head.y);
        this.egoLabel.position.set(sx, sy - 2);
      }
    }
    for (const av of this.avatarStates.values()) {
      const head = this.heads.get(av.id);
      if (head) {
        const [sx, sy] = this.toOverlay(head.x, head.y);
        av.label.position.set(sx, sy - 2);
      }
    }
    for (const [id, b] of this.bubbles) {
      const head = this.heads.get(id);
      if (head) {
        const [sx, sy] = this.toOverlay(head.x, head.y);
        b.box.position.set(sx, sy - 20);
      }
    }
  }

  // ---- actor depth cues: ground shadow, zero-FBO rim light, perspective scale ----------------------

  private decorFor(key: string): Decor {
    let d = this.decor.get(key);
    if (d) return d;
    const shadow = new Sprite(shadowTexture());
    shadow.anchor.set(0.5);
    shadow.eventMode = 'none';
    this.actorLayer.addChild(shadow);

    // Pre-baked white silhouette + sprite.tint + additive blend: zero WebGL FBO switches per actor!
    const rim = new Sprite();
    rim.anchor.set(0.5, 1);
    rim.blendMode = 'add';
    rim.eventMode = 'none';
    this.actorLayer.addChild(rim);

    d = { shadow, rim };
    this.decor.set(key, d);
    return d;
  }

  /**
   * Place the shadow and rim light of one actor. (fx, fy) is the foot centre in native pixels,
   * z its draw order so shadow/rim always sit just behind the sprite.
   */
  private dress(key: string, frame: AgiFrameTex, fx: number, fy: number, w: number, h: number, scale: number, z: number, ghost = false): void {
    const d = this.decorFor(key);
    if (this.fxBypassed) {
      d.shadow.visible = false;
      d.rim.visible = false;
      return;
    }
    let best: LightInfo | null = null, bw = 0;
    for (const li of this.lightInfo) {
      const wgt = Math.max(0, 1 - Math.hypot(fx - li.x, (fy - h / 2 - li.y) * 1.3) / (li.radius * 1.35)) * Math.min(1, li.power * 2.2);
      if (wgt > bw) { bw = wgt; best = li; }
    }
    const sw = w * scale;
    let ox = 1.5, oy = 0, width = sw * 0.95, alpha = 0.5;
    if (best && bw > 0.05) {
      const dx = fx - best.x, dy = fy - h / 2 - best.y;
      const len = Math.hypot(dx, dy) || 1;
      ox = (dx / len) * (2 + 7 * bw);
      oy = (dy / len) * 2 * bw;
      width = sw * (0.95 + 0.6 * bw);
      alpha = 0.5 + 0.2 * bw;
    }
    d.shadow.visible = true;
    d.shadow.position.set(fx + ox, fy - 1 + oy);
    d.shadow.width = width;
    d.shadow.height = 5 + 2 * bw;
    d.shadow.alpha = ghost ? alpha * 0.55 : alpha;
    d.shadow.zIndex = z - 0.0004;

    d.rim.visible = !!best && bw > 0.12 && frame.rimTexture !== Texture.EMPTY;
    if (d.rim.visible && best) {
      const dx = best.x - fx, dy = best.y - (fy - h / 2);
      const len = Math.hypot(dx, dy) || 1;
      d.rim.texture = frame.rimTexture;
      d.rim.scale.set(scale);
      d.rim.position.set(fx + (dx / len) * 1.2, fy + (dy / len) * 0.8);
      d.rim.tint = best.tint;
      d.rim.alpha = Math.min(0.85, (ghost ? 0.55 : 0.9) * bw);
      d.rim.zIndex = z - 0.0002;
    }
  }

  /** Characters get slightly larger as they walk toward the camera. */
  private static depthScale(y: number): number {
    return 0.95 + 0.13 * Math.max(0, Math.min(1, y / H));
  }

  private applyObjRender(st: ObjState): void {
    const w = st.frame.texture.width;
    const h = st.frame.texture.height;
    const footY = st.ry - 1;
    const z = priorityStartY(st.pri) + footY * 0.001;
    const scale = st.walker && !this.fxBypassed ? AgiScene.depthScale(footY) : 1;
    st.sprite.texture = st.frame.texture;
    st.sprite.anchor.set(0.5, 1);
    st.sprite.scale.set(scale);
    st.sprite.position.set(st.rx, st.ry);
    st.sprite.zIndex = z;
    if (st.walker) {
      this.dress(`o${st.id}`, st.frame, st.rx, st.ry, w, h, scale, z, false);
    }
    if (st.id === 0) {
      const head = { x: st.rx, y: st.ry - h * scale };
      this.egoNorm = (st.rx / W - 0.5) * 2;
      this.focusTarget = Math.max(0, Math.min(1, footY / H));
      if (this.ownerId) this.heads.set(this.ownerId, head);
      this.egoLabel.text = this.ownerId ? `★ ${this.names[this.ownerId] ?? ''}` : '';
      const [sx, sy] = this.toOverlay(head.x, head.y);
      this.egoLabel.position.set(sx, sy - 2);
      this.egoLabel.visible = !!this.ownerId;
    }
  }

  private applyAvatarRender(av: AvatarState): void {
    const w = av.frame.texture.width;
    const h = av.frame.texture.height;
    const footY = av.ry - 1;
    const scale = this.fxBypassed ? 1 : AgiScene.depthScale(footY);
    const pri = priorityFromY(Math.round(footY));
    const z = priorityStartY(pri) + footY * 0.001;
    av.sprite.texture = av.frame.texture;
    av.sprite.anchor.set(0.5, 1);
    av.sprite.scale.set(scale);
    av.sprite.position.set(av.rx, av.ry);
    av.sprite.zIndex = z;
    this.dress(`a${av.id}`, av.frame, av.rx, av.ry, w, h, scale, z, true);
    av.label.text = av.name;
    const head = { x: av.rx, y: av.ry - h * scale };
    this.heads.set(av.id, head);
    const [sx, sy] = this.toOverlay(head.x, head.y);
    av.label.position.set(sx, sy - 2);
  }

  // ---- objects -----------------------------------------------------------------------------

  private frames(view: number): AgiFrameTex[][] | null {
    if (this.views.has(view)) return this.views.get(view)!;
    if (!this.loading.has(view)) {
      this.loading.add(view);
      this.viewsAsked++;
      void loadAgiView(view).then((f) => {
        if (f) this.views.set(view, f);
        this.loading.delete(view);
        this.viewsDone++;
        // Re-apply the latest frame immediately so actors in static rooms appear as soon as their view loads!
        if (f && this.lastFrame) this.update(this.lastFrame);
      });
    }
    return null;
  }

  /** Sprite loading since the last call to `resetViewProgress`: how many views were wanted and how many arrived. */
  viewProgress(): { done: number; total: number } { return { done: this.viewsDone, total: this.viewsAsked }; }
  resetViewProgress(): void { this.viewsAsked = this.loading.size; this.viewsDone = 0; }

  update(frame: AgiFrame): void {
    this.lastFrame = frame;
    this.ownerId = frame.egoOwner;
    this.applyFxBypass(frame);

    const snapped = frame.room !== this.lastFrameRoom || frame.picVersion !== this.lastPicVersion;
    this.lastFrameRoom = frame.room;
    this.lastPicVersion = frame.picVersion;

    const seen = new Set<number>();
    const dressed = new Set<string>();
    this.heads.clear();

    for (const o of frame.objs) {
      const loops = this.frames(o.view);
      const f = loops?.[o.loop]?.[o.cel];
      if (!f) continue;
      seen.add(o.id);
      const w = f.texture.width;
      // AGI: x = left edge in 160-wide units, y = baseline row; the bottom edge of the row is y + 1.
      const tx = o.x * 2 + w / 2;
      const ty = o.y + 1;
      const walker = o.id === 0 || (loops?.length ?? 0) >= 4;
      let st = this.objStates.get(o.id);
      if (!st) {
        const sprite = new Sprite();
        this.actorLayer.addChild(sprite);
        st = { id: o.id, sprite, frame: f, tx, ty, rx: tx, ry: ty, pri: o.pri, walker };
        this.objStates.set(o.id, st);
      } else {
        st.frame = f;
        st.tx = tx;
        st.ty = ty;
        st.pri = o.pri;
        st.walker = walker;
        if (snapped || Math.hypot(tx - st.rx, ty - st.ry) > TELEPORT_DIST) {
          st.rx = tx;
          st.ry = ty;
        }
      }
      if (walker) dressed.add(`o${o.id}`);
      this.applyObjRender(st);
    }

    for (const [id, st] of this.objStates) {
      if (!seen.has(id)) {
        st.sprite.destroy();
        this.objStates.delete(id);
      }
    }
    if (!seen.has(0)) this.egoLabel.visible = false;

    const live = new Set<string>();
    const egoLoops = this.frames(0);
    for (const a of frame.avatars) {
      const loop = egoLoops?.[a.loop];
      const f = loop?.[a.cel % Math.max(1, loop?.length ?? 1)];
      if (!f) continue;
      live.add(a.id);
      const w = f.texture.width;
      const tx = a.x * 2 + w / 2;
      const ty = a.y + 1;
      let av = this.avatarStates.get(a.id);
      if (!av) {
        const sprite = new Sprite();
        sprite.alpha = 0.6;
        this.actorLayer.addChild(sprite);
        const label = new Text({
          text: a.name,
          style: { fontFamily: FONT, fontSize: 11, fill: 0xaec4e8, stroke: { color: 0x000000, width: 3 } },
          resolution: DPR,
        });
        label.anchor.set(0.5, 1);
        this.overlay.addChild(label);
        av = { id: a.id, name: a.name, sprite, label, frame: f, tx, ty, rx: tx, ry: ty };
        this.avatarStates.set(a.id, av);
      } else {
        av.name = a.name;
        av.frame = f;
        av.tx = tx;
        av.ty = ty;
        if (snapped || Math.hypot(tx - av.rx, ty - av.ry) > TELEPORT_DIST) {
          av.rx = tx;
          av.ry = ty;
        }
      }
      dressed.add(`a${a.id}`);
      this.applyAvatarRender(av);
    }

    for (const [id, av] of this.avatarStates) {
      if (!live.has(id)) {
        av.sprite.destroy();
        av.label.destroy();
        this.avatarStates.delete(id);
      }
    }
    for (const [key, d] of this.decor) {
      if (!dressed.has(key)) {
        d.shadow.destroy();
        d.rim.destroy();
        this.decor.delete(key);
      }
    }
  }

  // ---- chat bubbles ----------------------------------------------------------------------------

  showBubble(playerId: string, text: string): void {
    this.bubbles.get(playerId)?.box.destroy({ children: true });
    const t = new Text({ text, style: { fontFamily: FONT, fontSize: 12, fill: 0x111111, wordWrap: true, wordWrapWidth: 170 }, resolution: DPR });
    t.anchor.set(0.5, 1);
    t.position.set(0, -4);
    const bg = new Graphics()
      .roundRect(-t.width / 2 - 6, -t.height - 8, t.width + 12, t.height + 8, 5)
      .fill(0xfff6dc)
      .stroke({ color: 0x222222, width: 1 });
    const box = new Container();
    box.addChild(bg, t);
    this.overlay.addChild(box);
    this.bubbles.set(playerId, { box, until: performance.now() + BUBBLE_MS });
  }

  private tickBubbles(): void {
    const now = performance.now();
    for (const [id, b] of this.bubbles) {
      const head = this.heads.get(id);
      if (now > b.until || !head) {
        b.box.destroy({ children: true });
        this.bubbles.delete(id);
        continue;
      }
      const [sx, sy] = this.toOverlay(head.x, head.y);
      b.box.position.set(sx, sy - 20);
    }
  }
}
