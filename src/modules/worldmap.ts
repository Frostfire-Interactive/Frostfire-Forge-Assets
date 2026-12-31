import fs from "fs";
import path from "path";
import { decodePng, encodePng, type RGBAImage } from "./png";

/** Layers that are game data, not art (never drawn). */
const HIDDEN = /collision|nopvp|no-pvp/i;
const GID_MASK = 0x1fffffff;
/** The sea / void behind transparent tiles (a map's own backgroundcolor wins). */
const BACKGROUND: [number, number, number] = [16, 20, 32];

/** Decoded tileset images by file name, shared by every map baked in one pass (read only; null when unreadable). */
export class TilesetImages {
  private images = new Map<string, RGBAImage | null>();
  constructor(private dir: string) {}
  get(name: string): RGBAImage | null {
    if (this.images.has(name)) return this.images.get(name)!;
    let img: RGBAImage | null = null;
    const file = path.join(this.dir, name);
    try { if (fs.existsSync(file)) img = decodePng(fs.readFileSync(file)); } catch { img = null; }
    this.images.set(name, img);
    return img;
  }
}

export function bakeWorldMap(map: any, images: TilesetImages): Buffer {
  const W = Number(map.width) || 0, H = Number(map.height) || 0;
  if (!W || !H) throw new Error("map without a size");
  const bg = typeof map.backgroundcolor === "string" && /^#[0-9a-f]{6}$/i.test(map.backgroundcolor)
    ? [1, 3, 5].map(i => parseInt(map.backgroundcolor.slice(i, i + 2), 16)) as [number, number, number] : BACKGROUND;
  const rgb = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i++) { rgb[i * 3] = bg[0]; rgb[i * 3 + 1] = bg[1]; rgb[i * 3 + 2] = bg[2]; }

  const sheets = (map.tilesets ?? []).filter((t: any) => t?.image).sort((a: any, b: any) => b.firstgid - a.firstgid).map((t: any) => {
    const img = images.get(path.basename(String(t.image)));
    const tw = Number(t.tilewidth) || 16, th = Number(t.tileheight) || 16;
    return { first: Number(t.firstgid), img, tw, th, cols: Number(t.columns) || (img ? Math.floor(img.width / tw) : 1) };
  });
  // average colour and coverage of a gid, cached
  const avg = new Map<number, [number, number, number, number]>();
  const colourOf = (gid: number) => {
    let c = avg.get(gid);
    if (c) return c;
    c = [0, 0, 0, 0];
    const s = sheets.find((t: any) => gid >= t.first);
    if (s?.img) {
      const id = gid - s.first, cx = (id % s.cols) * s.tw, cy = Math.floor(id / s.cols) * s.th;
      let r = 0, g = 0, b = 0, a = 0;
      for (let y = 0; y < s.th; y++) for (let x = 0; x < s.tw; x++) {
        const px = cx + x, py = cy + y;
        if (px >= s.img.width || py >= s.img.height) continue;
        const i = (py * s.img.width + px) * 4, al = s.img.data[i + 3]! / 255;
        r += s.img.data[i]! * al; g += s.img.data[i + 1]! * al; b += s.img.data[i + 2]! * al; a += al;
      }
      c = a > 0 ? [r / a, g / a, b / a, a / (s.tw * s.th)] : [0, 0, 0, 0];
    }
    avg.set(gid, c);
    return c;
  };

  for (const layer of map.layers ?? []) {
    if (layer?.type !== "tilelayer" || layer.visible === false || HIDDEN.test(String(layer.name ?? ""))) continue;
    const chunks = Array.isArray(layer.chunks) ? layer.chunks : Array.isArray(layer.data) ? [{ x: 0, y: 0, width: W, height: H, data: layer.data }] : [];
    for (const ch of chunks) {
      const data = ch?.data;
      if (!Array.isArray(data)) continue;
      const cw = Number(ch.width) || W, cx0 = Number(ch.x) || 0, cy0 = Number(ch.y) || 0;
      for (let k = 0; k < data.length; k++) {
        const gid = data[k] & GID_MASK;
        if (!gid) continue;
        const x = cx0 + (k % cw), y = cy0 + Math.floor(k / cw);
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const [r, g, b, a] = colourOf(gid);
        if (a <= 0) continue;
        const i = (y * W + x) * 3;
        rgb[i] = rgb[i]! * (1 - a) + r * a; rgb[i + 1] = rgb[i + 1]! * (1 - a) + g * a; rgb[i + 2] = rgb[i + 2]! * (1 - a) + b * a;
      }
    }
  }
  const px = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H * 3; i++) px[i] = Math.round(rgb[i]!);
  return encodePng(W, H, px, 3);
}

/** How many pixels a side a tile has in the sharp image of a map, and the longest edge of that image: a larger map has fewer. */
const SHARP_TILE = 8, SHARP_MAX_EDGE = 4096;

/** How many pixels a side a tile has in the sharp image of a map of W x H tiles. */
function sharpTile(W: number, H: number): number {
  let size = SHARP_TILE;
  while (size > 1 && Math.max(W, H) * size > SHARP_MAX_EDGE) size /= 2;
  return size;
}

/** The map drawn from its tiles' own art, for the world map view of a small map: of a dungeon only the way through, and nothing where
 *  its wild ground is. Null for a map too large for more than a pixel a tile. */
export function bakeSharpMap(map: any, images: TilesetImages): Buffer | null {
  const W = Number(map.width) || 0, H = Number(map.height) || 0, size = sharpTile(W, H);
  if (size < 2) return null;
  const { px } = drawTiles(map, images, size), reached = reachedFrom(map, W, H);
  return reached && !inRock(px, reached, W, H, size) ? encodePng(W * size, H * size, wayThrough(px, farFrom(reached, W, H), W, H, size), 4, 6) : encodePng(W * size, H * size, px, 3, 6);
}

/** The most tiles a side a picture of a spot shows. */
const SPOT_TILES = 32;

/** A square piece of a map as a picture: `wide` px of the map (its own px) with its corner at x, y. Null when it is not on the map. */
export function bakeSpot(map: any, images: TilesetImages, at: { x: number; y: number; wide: number }): Buffer | null {
  const W = Number(map.width) || 0, H = Number(map.height) || 0, side = Number(map.tilewidth) || 16;
  const n = Math.min(SPOT_TILES, W, H, Math.round(at.wide / side)), left = Math.floor(at.x / side), top = Math.floor(at.y / side);
  if (!(n >= 1) || !(left >= 0 && top >= 0 && left < W && top < H)) return null;
  const x0 = Math.min(left, W - n), y0 = Math.min(top, H - n);
  const layers = (map.layers ?? []).filter((layer: any) => layer?.type === "tilelayer").map((layer: any) => {
    const data = new Array<number>(n * n).fill(0);
    const chunks = Array.isArray(layer.chunks) ? layer.chunks : Array.isArray(layer.data) ? [{ x: 0, y: 0, width: W, data: layer.data }] : [];
    for (const chunk of chunks) {
      const wide = Number(chunk.width) || W, cx = Number(chunk.x) || 0, cy = Number(chunk.y) || 0, high = Math.ceil((chunk.data?.length ?? 0) / wide);
      for (let y = Math.max(y0, cy); y < Math.min(y0 + n, cy + high); y++) for (let x = Math.max(x0, cx); x < Math.min(x0 + n, cx + wide); x++) data[(y - y0) * n + x - x0] = chunk.data[(y - cy) * wide + x - cx] ?? 0;
    }
    return { ...layer, chunks: undefined, data };
  });
  return encodePng(n * SHARP_TILE, n * SHARP_TILE, drawTiles({ ...map, width: n, height: n, layers }, images, SHARP_TILE).px, 3, 6);
}

/** Ground darker than this (0 to 255) is solid rock, which the world map leaves out itself. */
const ROCK_LIGHT = 30;

/** Whether what lies round a dungeon's way through is solid rock. */
function inRock(px: Uint8Array, reached: Uint8Array, W: number, H: number, size: number): boolean {
  let sum = 0, count = 0;
  for (let y = 0, i = 0; y < H * size; y++) for (let x = 0; x < W * size; x++, i += 3) {
    if (reached[Math.floor(y / size) * W + Math.floor(x / size)]) continue;
    sum += px[i]! + px[i + 1]! + px[i + 2]!;
    count += 3;
  }
  return !count || sum / count < ROCK_LIGHT;
}

/** How far each tile is from the way through, in two passes over the map. */
function farFrom(reached: Uint8Array, W: number, H: number): Float32Array {
  const far = new Float32Array(W * H).fill(1e6);
  const from = (at: number, x: number, y: number, step: number) => { if (x >= 0 && y >= 0 && x < W && y < H) far[at] = Math.min(far[at]!, far[y * W + x]! + step); };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const at = y * W + x;
    if (reached[at]) far[at] = 0;
    from(at, x - 1, y, 1); from(at, x, y - 1, 1); from(at, x - 1, y - 1, Math.SQRT2); from(at, x + 1, y - 1, Math.SQRT2);
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const at = y * W + x;
    from(at, x + 1, y, 1); from(at, x, y + 1, 1); from(at, x + 1, y + 1, Math.SQRT2); from(at, x - 1, y + 1, Math.SQRT2);
  }
  return far;
}

/** The cliffs that stand this near the way through (tiles) are its rim and show whole, and all is gone this much further out. */
const RIM = 2, RIM_SOFT = 1.5;

/** A dungeon's picture (RGBA) with all but its way through and the rim of that clear. */
function wayThrough(px: Uint8Array, far: Float32Array, W: number, H: number, size: number): Uint8Array {
  const wide = W * size, out = new Uint8Array(wide * H * size * 4);
  const farAt = (x: number, y: number) => far[Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))]!;
  for (let y = 0; y < H * size; y++) {
    const fy = (y + 0.5) / size - 0.5, y0 = Math.floor(fy), ay = fy - y0;
    for (let x = 0; x < wide; x++) {
      const fx = (x + 0.5) / size - 0.5, x0 = Math.floor(fx), ax = fx - x0;
      const away = (farAt(x0, y0) * (1 - ax) + farAt(x0 + 1, y0) * ax) * (1 - ay) + (farAt(x0, y0 + 1) * (1 - ax) + farAt(x0 + 1, y0 + 1) * ax) * ay;
      const share = Math.min(1, Math.max(0, 1 - (away - RIM) / RIM_SOFT));
      if (!share) continue;
      const i = (y * wide + x) * 3, o = (y * wide + x) * 4;
      out[o] = px[i]!; out[o + 1] = px[i + 1]!; out[o + 2] = px[i + 2]!;
      out[o + 3] = Math.round(share * 255);
    }
  }
  return out;
}

/** The tiles that can be walked to from a map's dungeon portals, or null for a map without one, or without collisions. */
function reachedFrom(map: any, W: number, H: number): Uint8Array | null {
  const layers: any[] = map.layers ?? [];
  const portals = layers.filter((l) => l?.type === "objectgroup" && /^dungeon portals$/i.test(String(l.name ?? ""))).flatMap((l) => l.objects ?? []);
  const walls = layers.filter((l) => l?.type === "tilelayer" && /collision/i.test(String(l.name ?? "")));
  if (!portals.length || !walls.length) return null;
  const blocked = new Uint8Array(W * H);
  for (const layer of walls) for (const ch of Array.isArray(layer.chunks) ? layer.chunks : [{ x: 0, y: 0, width: W, data: layer.data }]) {
    if (!Array.isArray(ch?.data)) continue;
    for (let k = 0; k < ch.data.length; k++) {
      const x = Number(ch.x) + (k % ch.width), y = Number(ch.y) + Math.floor(k / ch.width);
      if (ch.data[k] && x >= 0 && y >= 0 && x < W && y < H) blocked[y * W + x] = 1;
    }
  }
  const reached = new Uint8Array(W * H), open: number[] = [];
  const reach = (x: number, y: number) => {
    const at = y * W + x;
    if (x < 0 || y < 0 || x >= W || y >= H || blocked[at] || reached[at]) return;
    reached[at] = 1;
    open.push(at);
  };
  const tw = Number(map.tilewidth) || 16, th = Number(map.tileheight) || 16;
  for (const p of portals) {
    for (let y = Math.floor(p.y / th) - 1; y <= Math.ceil((p.y + (p.height || 0)) / th); y++) {
      for (let x = Math.floor(p.x / tw) - 1; x <= Math.ceil((p.x + (p.width || 0)) / tw); x++) reach(x, y);
    }
  }
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    const x = at % W, y = Math.floor(at / W);
    reach(x + 1, y); reach(x - 1, y); reach(x, y + 1); reach(x, y - 1);
  }
  return open.length || reached.includes(1) ? reached : null;
}

/** The map's tiles at `size` px each (RGB). */
function drawTiles(map: any, images: TilesetImages, size: number): { px: Uint8Array; size: number } {
  const W = Number(map.width) || 0, H = Number(map.height) || 0;
  if (!W || !H) throw new Error("map without a size");
  const bg = typeof map.backgroundcolor === "string" && /^#[0-9a-f]{6}$/i.test(map.backgroundcolor)
    ? [1, 3, 5].map(i => parseInt(map.backgroundcolor.slice(i, i + 2), 16)) as [number, number, number] : BACKGROUND;
  const wide = W * size, px = new Uint8Array(wide * H * size * 3);
  for (let i = 0; i < px.length; i += 3) { px[i] = bg[0]; px[i + 1] = bg[1]; px[i + 2] = bg[2]; }
  const sheets = (map.tilesets ?? []).filter((t: any) => t?.image).sort((a: any, b: any) => b.firstgid - a.firstgid).map((t: any) => {
    const img = images.get(path.basename(String(t.image)));
    const tw = Number(t.tilewidth) || 16, th = Number(t.tileheight) || 16;
    return { first: Number(t.firstgid), img, tw, th, cols: Number(t.columns) || (img ? Math.floor(img.width / tw) : 1) };
  });
  /** A tile's art at the size it is drawn: r, g, b already times how much it covers (0 to 1), then that. Null when it is clear. */
  const art = new Map<number, Float32Array | null>();
  const artOf = (gid: number): Float32Array | null => {
    const had = art.get(gid);
    if (had !== undefined) return had;
    let out: Float32Array | null = null;
    const s = sheets.find((t: any) => gid >= t.first);
    if (s?.img) {
      const id = gid - s.first, cx = (id % s.cols) * s.tw, cy = Math.floor(id / s.cols) * s.th, made = new Float32Array(size * size * 4);
      let covers = 0;
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const x0 = Math.floor(x * s.tw / size), x1 = Math.max(x0 + 1, Math.floor((x + 1) * s.tw / size));
        const y0 = Math.floor(y * s.th / size), y1 = Math.max(y0 + 1, Math.floor((y + 1) * s.th / size));
        const o = (y * size + x) * 4, n = (x1 - x0) * (y1 - y0);
        for (let ay = y0; ay < y1; ay++) for (let ax = x0; ax < x1; ax++) {
          if (cx + ax >= s.img.width || cy + ay >= s.img.height) continue;
          const i = ((cy + ay) * s.img.width + cx + ax) * 4, a = s.img.data[i + 3]! / 255 / n;
          for (let c = 0; c < 3; c++) made[o + c] = made[o + c]! + s.img.data[i + c]! * a;
          made[o + 3] = made[o + 3]! + a;
        }
        covers += made[o + 3]!;
      }
      if (covers > 0) out = made;
    }
    art.set(gid, out);
    return out;
  };
  for (const layer of map.layers ?? []) {
    if (layer?.type !== "tilelayer" || layer.visible === false || HIDDEN.test(String(layer.name ?? ""))) continue;
    const chunks = Array.isArray(layer.chunks) ? layer.chunks : Array.isArray(layer.data) ? [{ x: 0, y: 0, width: W, height: H, data: layer.data }] : [];
    for (const ch of chunks) {
      const data = ch?.data;
      if (!Array.isArray(data)) continue;
      const cw = Number(ch.width) || W, cx0 = Number(ch.x) || 0, cy0 = Number(ch.y) || 0;
      for (let k = 0; k < data.length; k++) {
        const gid = data[k] & GID_MASK;
        if (!gid) continue;
        const x = cx0 + (k % cw), y = cy0 + Math.floor(k / cw);
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const tile = artOf(gid);
        if (!tile) continue;
        for (let ty = 0, t = 0; ty < size; ty++) for (let tx = 0, i = ((y * size + ty) * wide + x * size) * 3; tx < size; tx++, i += 3, t += 4) {
          const under = 1 - tile[t + 3]!;
          px[i] = Math.round(px[i]! * under + tile[t]!);
          px[i + 1] = Math.round(px[i + 1]! * under + tile[t + 1]!);
          px[i + 2] = Math.round(px[i + 2]! * under + tile[t + 2]!);
        }
      }
    }
  }
  return { px, size };
}

/** The longest edge, in pixels, of the image baked for a world: larger worlds are baked several tiles to a pixel. */
const CHUNKED_MAX_EDGE = 4096;

/** A map held chunk by chunk (a world, modules/worldstore.ts): what the bake needs of it. */
export interface ChunkedMap {
  width: number;
  height: number;
  chunkSize: number;
  tilesets: any[];
  backgroundcolor?: string;
  /** Tile layers in drawing order; `tileIndex` picks the layer's tiles out of a chunk. */
  layers: { name: string; visible: boolean; tileIndex: number }[];
  /** The tiles of one chunk: one array of chunkSize * chunkSize gids per tile layer, by tileIndex. */
  readChunk: (chunkX: number, chunkY: number) => number[][];
}

/** How many tiles one pixel of a world's baked image covers along each axis (a power of two, 1 for a small world). */
export function chunkedMapScale(map: Pick<ChunkedMap, "width" | "height" | "chunkSize">): number {
  let scale = 1;
  while (Math.max(map.width, map.height) / scale > CHUNKED_MAX_EDGE && scale < map.chunkSize) scale *= 2;
  return scale;
}

export function bakeChunkedWorldMap(map: ChunkedMap, images: TilesetImages): { png: Buffer; scale: number } {
  const bake = new ChunkedMapBake(map, images);
  bake.drawAll();
  return { png: bake.png(), scale: bake.scale };
}

export class ChunkedMapBake {
  readonly scale: number;
  readonly width: number;
  readonly height: number;
  /** RGB, three bytes per pixel. */
  readonly pixels: Uint8Array;
  private readonly bg: [number, number, number];
  private readonly drawn: ChunkedMap["layers"];
  private readonly sheets: { first: number; img: RGBAImage | null; tw: number; th: number; cols: number }[];
  // average colour and coverage of a gid, cached
  private readonly avg = new Map<number, [number, number, number, number]>();
  private readonly rgb: Float32Array;

  /** `pixels` (RGB, of the same size) starts the image from an earlier bake; without it the image is empty. */
  constructor(private readonly map: ChunkedMap, images: TilesetImages, pixels?: Uint8Array) {
    const W = map.width, H = map.height, cs = map.chunkSize;
    if (!W || !H || !cs) throw new Error("map without a size");
    this.scale = chunkedMapScale(map);
    this.width = Math.floor(W / this.scale);
    this.height = Math.floor(H / this.scale);
    if (pixels && pixels.length !== this.width * this.height * 3) throw new Error("the earlier image has another size");
    this.pixels = pixels ?? new Uint8Array(this.width * this.height * 3);
    this.bg = typeof map.backgroundcolor === "string" && /^#[0-9a-f]{6}$/i.test(map.backgroundcolor)
      ? [1, 3, 5].map(i => parseInt(map.backgroundcolor!.slice(i, i + 2), 16)) as [number, number, number] : BACKGROUND;
    this.sheets = (map.tilesets ?? []).filter((t: any) => t?.image).sort((a: any, b: any) => b.firstgid - a.firstgid).map((t: any) => {
      const img = images.get(path.basename(String(t.image)));
      const tw = Number(t.tilewidth) || 16, th = Number(t.tileheight) || 16;
      return { first: Number(t.firstgid), img, tw, th, cols: Number(t.columns) || (img ? Math.floor(img.width / tw) : 1) };
    });
    this.drawn = map.layers.filter(l => l.visible !== false && !HIDDEN.test(String(l.name ?? "")));
    this.rgb = new Float32Array(cs * cs * 3);
  }

  /** Start from an earlier bake's PNG; null when it cannot be read or has another size. */
  static fromPng(map: ChunkedMap, images: TilesetImages, png: Uint8Array): ChunkedMapBake | null {
    try {
      const img = decodePng(png);
      const rgb = new Uint8Array(img.width * img.height * 3);
      for (let i = 0, o = 0; i < img.width * img.height; i++, o += 3) {
        rgb[o] = img.data[i * 4]!; rgb[o + 1] = img.data[i * 4 + 1]!; rgb[o + 2] = img.data[i * 4 + 2]!;
      }
      return new ChunkedMapBake(map, images, rgb);
    } catch {
      return null;
    }
  }

  private colourOf(gid: number): [number, number, number, number] {
    let c = this.avg.get(gid);
    if (c) return c;
    c = [0, 0, 0, 0];
    const s = this.sheets.find(t => gid >= t.first);
    if (s?.img) {
      const id = gid - s.first, cx = (id % s.cols) * s.tw, cy = Math.floor(id / s.cols) * s.th;
      let r = 0, g = 0, b = 0, a = 0;
      for (let y = 0; y < s.th; y++) for (let x = 0; x < s.tw; x++) {
        const px = cx + x, py = cy + y;
        if (px >= s.img.width || py >= s.img.height) continue;
        const i = (py * s.img.width + px) * 4, al = s.img.data[i + 3]! / 255;
        r += s.img.data[i]! * al; g += s.img.data[i + 1]! * al; b += s.img.data[i + 2]! * al; a += al;
      }
      c = a > 0 ? [r / a, g / a, b / a, a / (s.tw * s.th)] : [0, 0, 0, 0];
    }
    this.avg.set(gid, c);
    return c;
  }

  /** Draw one chunk (its pixels are replaced). */
  drawChunk(cx: number, cy: number): void {
    const cs = this.map.chunkSize, scale = this.scale, per = cs / scale, n = scale * scale, rgb = this.rgb, bg = this.bg;
    if (cx < 0 || cy < 0 || cx * cs >= this.map.width || cy * cs >= this.map.height) return;
    const tiles = this.map.readChunk(cx, cy);
    for (let i = 0; i < cs * cs; i++) { rgb[i * 3] = bg[0]; rgb[i * 3 + 1] = bg[1]; rgb[i * 3 + 2] = bg[2]; }
    for (const layer of this.drawn) {
      const data = tiles[layer.tileIndex];
      if (!data) continue;
      for (let k = 0; k < cs * cs; k++) {
        const gid = data[k]! & GID_MASK;
        if (!gid) continue;
        const [r, g, b, a] = this.colourOf(gid);
        if (a <= 0) continue;
        const i = k * 3;
        rgb[i] = rgb[i]! * (1 - a) + r * a; rgb[i + 1] = rgb[i + 1]! * (1 - a) + g * a; rgb[i + 2] = rgb[i + 2]! * (1 - a) + b * a;
      }
    }
    for (let py = 0; py < per; py++) for (let qx = 0; qx < per; qx++) {
      const ox = cx * per + qx, oy = cy * per + py;
      if (ox >= this.width || oy >= this.height) continue;
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const i = ((py * scale + dy) * cs + qx * scale + dx) * 3;
        r += rgb[i]!; g += rgb[i + 1]!; b += rgb[i + 2]!;
      }
      const o = (oy * this.width + ox) * 3;
      this.pixels[o] = Math.round(r / n); this.pixels[o + 1] = Math.round(g / n); this.pixels[o + 2] = Math.round(b / n);
    }
  }

  drawAll(): void {
    const cs = this.map.chunkSize;
    for (let cy = 0; cy * cs < this.map.height; cy++) for (let cx = 0; cx * cs < this.map.width; cx++) this.drawChunk(cx, cy);
  }

  png(): Buffer {
    return encodePng(this.width, this.height, this.pixels, 3);
  }
}
