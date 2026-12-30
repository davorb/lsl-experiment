import { Assets, Texture } from 'pixi.js';
import { celToRGBA, parseView, type ParsedView } from '../../shared/agi/view';
import { IndexSchema, RoomSchema, ViewSchema, type ContentIndex, type Room } from '../../shared/protocol';

export function pixelTexture(t: Texture): Texture {
  t.source.scaleMode = 'nearest';
  return t;
}

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

export async function loadIndex(): Promise<ContentIndex> {
  return IndexSchema.parse(await getJson('/content/index.json'));
}

export async function loadRoom(id: string): Promise<Room> {
  return RoomSchema.parse(await getJson(`/content/rooms/${encodeURIComponent(id)}.json`));
}

export async function tryTexture(path: string): Promise<Texture | null> {
  try {
    return pixelTexture(await Assets.load<Texture>(`/content/${path}`));
  } catch {
    return null;
  }
}

export interface Frame { texture: Texture; ax: number; ay: number }
export interface AgiFrameTex extends Frame {
  /** Pre-baked white silhouette matching the sprite's alpha mask, for zero-FBO additive rim lighting. */
  rimTexture: Texture;
}
export interface PlayerSprites {
  loops: Frame[][];
  dirs: Record<'right' | 'left' | 'down' | 'up', number>;
  frameMs: number;
  sit: Frame | null;
}

const viewCache = new Map<string, Promise<Frame[][] | null>>();

/** Frames for an extracted view (loops of cels, origin = foot point). Parallelized; failed fetches are not cached. */
export function loadView(view: string): Promise<Frame[][] | null> {
  let p = viewCache.get(view);
  if (!p) {
    p = (async () => {
      try {
        const v = ViewSchema.parse(await getJson(`/content/sprites/${encodeURIComponent(view)}/view.json`));
        const loops = await Promise.all(
          v.loops.map((loop) =>
            Promise.all(
              loop.map(async (cel) => {
                const tex = await tryTexture(`sprites/${view}/${cel.file}`);
                if (!tex) throw new Error(`missing cel ${cel.file}`);
                return { texture: tex, ax: cel.originX / cel.w, ay: cel.originY / cel.h };
              }),
            ),
          ),
        );
        return loops;
      } catch {
        viewCache.delete(view);
        return null;
      }
    })();
    viewCache.set(view, p);
  }
  return p;
}

function canvasFromRGBA(width: number, height: number, data: Uint8ClampedArray<ArrayBuffer>): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  c.getContext('2d')!.putImageData(new ImageData(data, width, height), 0, 0);
  return c;
}

function rimTextureFromRGBA(width: number, height: number, rgba: Uint8ClampedArray): Texture {
  const mask = new Uint8ClampedArray(new ArrayBuffer(rgba.length));
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3]! > 0) {
      mask[i] = 255;
      mask[i + 1] = 255;
      mask[i + 2] = 255;
      mask[i + 3] = 255;
    }
  }
  return pixelTexture(Texture.from(canvasFromRGBA(width, height, mask)));
}

function rimTextureFromTexture(tex: Texture): Texture {
  const w = tex.width, h = tex.height;
  if (w <= 0 || h <= 0) return Texture.EMPTY;
  const src = tex.source.resource as CanvasImageSource | null;
  if (!src) return tex;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  g.drawImage(src, 0, 0, w, h);
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, w, h);
  return pixelTexture(Texture.from(c));
}

const agiViewCache = new Map<number, Promise<AgiFrameTex[][] | null>>();
const parsedAgiViews = new Map<number, ParsedView>();

/**
 * Fast AGI view loader: fetches the single compact binary `/content/agi/view/<n>.bin` (1-3 KB), parses all
 * loops/cels client-side, and builds nearest-neighbor Pixi textures plus pre-baked white rim-light masks.
 * Falls back to parallelized PNG loading if `.bin` is unavailable (404). Failed fetches are never pinned.
 */
export function loadAgiView(viewNum: number): Promise<AgiFrameTex[][] | null> {
  let p = agiViewCache.get(viewNum);
  if (!p) {
    p = (async () => {
      try {
        const r = await fetch(`/content/agi/view/${viewNum}.bin`);
        if (r.ok) {
          const parsed = parseView(new Uint8Array(await r.arrayBuffer()));
          if (parsed) {
            parsedAgiViews.set(viewNum, parsed);
            return parsed.loops.map((loop) =>
              loop.cels.map((cel) => {
                if (cel.w <= 0 || cel.h <= 0) {
                  return { texture: Texture.EMPTY, rimTexture: Texture.EMPTY, ax: 0.5, ay: 1 };
                }
                const rgba = celToRGBA(cel);
                const texture = pixelTexture(Texture.from(canvasFromRGBA(rgba.width, rgba.height, rgba.data)));
                const rimTexture = rimTextureFromRGBA(rgba.width, rgba.height, rgba.data);
                return { texture, rimTexture, ax: 0.5, ay: 1 };
              }),
            );
          }
        }
        if (r.status === 404 || !r.ok) {
          const fallback = await loadView(String(viewNum));
          if (fallback) {
            return fallback.map((loop) =>
              loop.map((f) => ({ ...f, rimTexture: rimTextureFromTexture(f.texture) })),
            );
          }
        }
      } catch {
        // Fall through to cache eviction below.
      }
      agiViewCache.delete(viewNum);
      return null;
    })();
    agiViewCache.set(viewNum, p);
  }
  return p;
}

/** Render a single cel of an AGI view to a data URL straight from the cached `.bin` resource (0 PNG fetches). */
export async function viewCelDataUrl(viewNum: number, loop = 0, cel = 0): Promise<string> {
  if (!parsedAgiViews.has(viewNum)) await loadAgiView(viewNum);
  const parsed = parsedAgiViews.get(viewNum);
  const c = parsed?.loops[loop]?.cels[cel];
  if (c && c.w > 0 && c.h > 0) {
    const rgba = celToRGBA(c);
    return canvasFromRGBA(rgba.width, rgba.height, rgba.data).toDataURL('image/png');
  }
  return `/content/sprites/${viewNum}/${loop}_${cel}.png`;
}

/** Loads the Larry view named in index.json; null means "use the 16x32 rectangle fallback". */
export async function loadPlayerSprites(index: ContentIndex): Promise<PlayerSprites | null> {
  if (!index.player) return null;
  const loops = await loadView(index.player.view);
  if (!loops) return null;
  const sitLoops = index.player.sit ? await loadView(index.player.sit.view) : null;
  const sit = index.player.sit ? (sitLoops?.[index.player.sit.loop]?.[index.player.sit.cel] ?? null) : null;
  return { loops, dirs: index.player.dirs, frameMs: index.player.frameMs, sit };
}
