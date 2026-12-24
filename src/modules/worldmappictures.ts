import crypto from "crypto";
import fs from "fs";
import path from "path";

/** The folder of the assets the uploaded world map pictures are kept in, a file for each map: `<map>.<type>`. */
export const PICTURES_PATH = "worldmaps";

export type PictureType = "png" | "jpg" | "webp";
export const PICTURE_MIME: Record<PictureType, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
const TYPES = Object.keys(PICTURE_MIME) as PictureType[];

/** A picture uploaded for a map: its size (px), and a version that changes with its bytes. */
export interface PictureInfo { map: string; type: PictureType; width: number; height: number; bytes: number; version: string }

/** What is wrong with a picture that was sent. */
export class PictureError extends Error {}

/** The name a map's picture is kept by, or null for a name that is no file name. */
export function pictureMap(map: unknown): string | null {
  const name = String(map ?? "").trim().replace(/\.json$/i, "");
  return /^[A-Za-z0-9_-][A-Za-z0-9_. ~-]*$/.test(name) && !name.includes("..") ? name : null;
}

/** What a picture is, read from its first bytes, never from its name: its type and its size, or null for anything else. */
export function readPicture(data: Buffer): { type: PictureType; width: number; height: number } | null {
  const sized = (type: PictureType, width: number, height: number) => (width > 0 && height > 0 ? { type, width, height } : null);
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a && data.toString("latin1", 12, 16) === "IHDR") {
    return sized("png", data.readUInt32BE(16), data.readUInt32BE(20));
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    // the size is in the frame header (SOF0 to SOF15, but for the three marks among them that are something else)
    for (let at = 2; at + 9 < data.length;) {
      if (data[at] !== 0xff) return null;
      const mark = data[at + 1]!;
      if (mark === 0xff) { at++; continue; }
      if (mark >= 0xc0 && mark <= 0xcf && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) return sized("jpg", data.readUInt16BE(at + 7), data.readUInt16BE(at + 5));
      if (mark === 0x01 || (mark >= 0xd0 && mark <= 0xd8)) { at += 2; continue; }
      const length = data.readUInt16BE(at + 2);
      if (length < 2) return null;
      at += 2 + length;
    }
    return null;
  }
  if (data.length >= 30 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    const kind = data.toString("latin1", 12, 16);
    if (kind === "VP8X") return sized("webp", 1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3));
    if (kind === "VP8 ") return sized("webp", data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff);
    if (kind === "VP8L" && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return sized("webp", 1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
    }
  }
  return null;
}

/** The uploaded world map pictures of an assets folder, each read once and again when its file changes. */
export class WorldMapPictures {
  private held = new Map<string, { stamp: string; info: PictureInfo; data: Buffer }>();
  constructor(private assetPath: string) {}

  private get folder(): string { return path.join(this.assetPath, PICTURES_PATH); }

  /** A map's picture, or null when none was uploaded. */
  get(map: unknown): { info: PictureInfo; data: Buffer } | null {
    const name = pictureMap(map);
    if (!name) return null;
    for (const type of TYPES) {
      const file = path.join(this.folder, `${name}.${type}`);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const stamp = `${type}:${stat.size}:${stat.mtimeMs}`, held = this.held.get(name);
      if (held?.stamp === stamp) return held;
      const data = fs.readFileSync(file), read = readPicture(data);
      if (!read) continue;
      const entry = { stamp, data, info: infoOf(name, data, read) };
      this.held.set(name, entry);
      return entry;
    }
    this.held.delete(name);
    return null;
  }

  /** Every picture there is. */
  list(): PictureInfo[] {
    if (!fs.existsSync(this.folder)) return [];
    const names = new Set(fs.readdirSync(this.folder).filter((file) => TYPES.some((type) => file.endsWith(`.${type}`))).map((file) => file.slice(0, file.lastIndexOf("."))));
    return [...names].sort().map((name) => this.get(name)?.info).filter((info): info is PictureInfo => !!info);
  }

  /** Keeps a map's picture in place of the one it had. */
  save(map: unknown, data: Buffer): PictureInfo {
    const name = pictureMap(map);
    if (!name) throw new PictureError("That is no map name.");
    const read = readPicture(data);
    if (!read) throw new PictureError("The picture must be a PNG, JPEG or WebP file.");
    fs.mkdirSync(this.folder, { recursive: true });
    const file = path.join(this.folder, `${name}.${read.type}`);
    fs.writeFileSync(`${file}.tmp`, data);
    fs.renameSync(`${file}.tmp`, file);
    this.drop(name, read.type);
    this.held.delete(name);
    return infoOf(name, data, read);
  }

  /** Takes a map's picture away. False when it had none. */
  remove(map: unknown): boolean {
    const name = pictureMap(map);
    return !!name && this.drop(name);
  }

  private drop(name: string, except?: PictureType): boolean {
    let dropped = false;
    for (const type of TYPES) {
      const file = path.join(this.folder, `${name}.${type}`);
      if (type === except || !fs.existsSync(file)) continue;
      fs.unlinkSync(file);
      dropped = true;
    }
    this.held.delete(name);
    return dropped;
  }
}

function infoOf(map: string, data: Buffer, read: { type: PictureType; width: number; height: number }): PictureInfo {
  return { map, ...read, bytes: data.length, version: crypto.createHash("sha256").update(data).digest("hex").slice(0, 16) };
}
