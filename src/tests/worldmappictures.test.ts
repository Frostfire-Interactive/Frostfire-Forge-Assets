import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { PictureError, WorldMapPictures, pictureMap, readPicture } from "../modules/worldmappictures";

function png(width: number, height: number, tail = ""): Buffer {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.from(tail)]);
}
/** A JPEG's marks: an APP0 of 16 bytes, then the frame header. */
function jpg(width: number, height: number): Buffer {
  const app = Buffer.alloc(18);
  app.writeUInt16BE(0xffe0, 0);
  app.writeUInt16BE(16, 2);
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc2, 0);
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, frame]);
}
function webp(kind: "VP8X" | "VP8 " | "VP8L", width: number, height: number): Buffer {
  const data = Buffer.alloc(40);
  data.write("RIFF", 0, "latin1");
  data.write("WEBP", 8, "latin1");
  data.write(kind, 12, "latin1");
  if (kind === "VP8X") { data.writeUIntLE(width - 1, 24, 3); data.writeUIntLE(height - 1, 27, 3); }
  else if (kind === "VP8 ") { data.writeUInt16LE(width, 26); data.writeUInt16LE(height, 28); }
  else { data[20] = 0x2f; data.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21); }
  return data;
}

describe("readPicture", () => {
  test("reads the type and size of each kind from its bytes", () => {
    expect(readPicture(png(4096, 2048))).toEqual({ type: "png", width: 4096, height: 2048 });
    expect(readPicture(jpg(1920, 1080))).toEqual({ type: "jpg", width: 1920, height: 1080 });
    for (const kind of ["VP8X", "VP8 ", "VP8L"] as const) expect(readPicture(webp(kind, 2560, 1440))).toEqual({ type: "webp", width: 2560, height: 1440 });
  });
  test("refuses anything else, and a picture cut short", () => {
    for (const data of [Buffer.alloc(0), Buffer.from("<svg onload=alert(1)>"), Buffer.from("GIF89a-------------------------"), png(0, 10), png(10, 10).subarray(0, 20), jpg(10, 10).subarray(0, 22)]) {
      expect(readPicture(data)).toBeNull();
    }
  });
});

test("a map's name is a file name, never a path", () => {
  expect(pictureMap("overworld.json")).toBe("overworld");
  for (const bad of ["", "../secrets", "a/b", "a\\b", "..", "a..b", ".hidden", null]) expect(pictureMap(bad)).toBeNull();
});

describe("WorldMapPictures", () => {
  let dir: string, pictures: WorldMapPictures;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldmappictures-")); pictures = new WorldMapPictures(dir); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("keeps, lists and takes away a map's picture", () => {
    expect(pictures.list()).toEqual([]);
    const saved = pictures.save("overworld", png(100, 50));
    expect(saved).toMatchObject({ map: "overworld", type: "png", width: 100, height: 50, bytes: 33 });
    expect(pictures.get("overworld.json")?.info).toEqual(saved);
    expect(pictures.list()).toEqual([saved]);
    expect(pictures.remove("overworld")).toBe(true);
    expect(pictures.remove("overworld")).toBe(false);
    expect(pictures.get("overworld")).toBeNull();
  });
  test("a new picture replaces the one before, of another type too, with a new version", () => {
    const first = pictures.save("overworld", png(100, 50));
    const second = pictures.save("overworld", jpg(200, 100));
    expect(second.version).not.toBe(first.version);
    expect(fs.readdirSync(path.join(dir, "worldmaps"))).toEqual(["overworld.jpg"]);
    expect(pictures.get("overworld")?.info).toEqual(second);
  });
  test("a file that is no picture is refused and leaves the picture there is", () => {
    const kept = pictures.save("overworld", png(100, 50));
    expect(() => pictures.save("overworld", Buffer.from("no picture at all, only words in it"))).toThrow(PictureError);
    expect(() => pictures.save("../overworld", png(1, 1))).toThrow(PictureError);
    expect(pictures.get("overworld")?.info).toEqual(kept);
  });
  test("a file put there by hand is served", () => {
    fs.mkdirSync(path.join(dir, "worldmaps"));
    fs.writeFileSync(path.join(dir, "worldmaps", "cave.png"), png(8, 8));
    expect(pictures.list().map((p) => p.map)).toEqual(["cave"]);
  });
});
