import { describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { TilesetImages, bakeSharpMap, bakeSpot } from "../modules/worldmap";
import { decodePng, encodePng } from "../modules/png";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sharpmap-"));
// two tiles of 16 x 16: red with a green right half, and blue in its top half with nothing below
const sheet = new Uint8Array(32 * 16 * 4);
for (let y = 0; y < 16; y++) for (let x = 0; x < 32; x++) sheet.set(x < 8 ? [200, 0, 0, 255] : x < 16 ? [0, 200, 0, 255] : y < 8 ? [0, 0, 200, 255] : [0, 0, 0, 0], (y * 32 + x) * 4);
fs.writeFileSync(path.join(dir, "tiles.png"), encodePng(32, 16, sheet));
const map = (width: number, height: number, layers: any[]) => ({ width, height, tilesets: [{ firstgid: 1, image: "../tilesets/tiles.png", tilewidth: 16, tileheight: 16, columns: 2 }], layers });
const layer = (name: string, data: number[]) => ({ type: "tilelayer", name, data });
const at = (png: Buffer, x: number, y: number) => { const i = decodePng(png), o = (y * i.width + x) * 4; return [...i.data.subarray(o, o + 3)]; };

describe("the sharp image of a map", () => {
  test("draws each tile's own art, layer over layer, and none of the game data", () => {
    const png = bakeSharpMap(map(2, 1, [layer("Ground", [1, 1]), layer("Details", [0, 2]), layer("Collisions", [2, 2])]), new TilesetImages(dir))!;
    expect(decodePng(png)).toMatchObject({ width: 16, height: 8 });
    expect(at(png, 1, 1)).toEqual([200, 0, 0]);
    expect(at(png, 6, 1)).toEqual([0, 200, 0]);
    // the tile over it covers its top half only
    expect(at(png, 9, 1)).toEqual([0, 0, 200]);
    expect(at(png, 9, 6)).toEqual([200, 0, 0]);
  });

  test("of a dungeon only the way through and its rim show, and of any other map all of it", () => {
    // 60 x 60 tiles; the way through is the column at x = 8, walled in on both sides
    const n = 60, grid = (f: (x: number) => number) => Array.from({ length: n * n }, (_, k) => f(k % n));
    const portal = { type: "objectgroup", name: "Dungeon Portals", objects: [{ x: 128, y: 480, width: 16, height: 16 }] };
    const layers = [layer("Ground", grid(() => 1)), layer("Collisions", grid((x) => (x === 8 ? 0 : 1)))];
    const bake = (parts: any[]) => { const image = decodePng(bakeSharpMap(map(n, n, parts), new TilesetImages(dir))!); return (x: number, y: number) => image.data[((y * 8 + 4) * image.width + x * 8 + 4) * 4 + 3]!; };
    const seen = bake([...layers, portal]);
    expect([seen(8, 30), seen(8, 0), seen(7, 30), seen(9, 30)]).toEqual([255, 255, 255, 255]);
    expect([seen(3, 30), seen(13, 30), seen(59, 30)]).toEqual([0, 0, 0]);
    expect(bake(layers)(59, 30)).toBe(255);
  });

  test("halls in solid rock stay whole: the world map leaves the rock out itself", () => {
    const n = 30, grid = (f: (x: number) => number) => Array.from({ length: n * n }, (_, k) => f(k % n));
    const portal = { type: "objectgroup", name: "Dungeon Portals", objects: [{ x: 128, y: 240, width: 16, height: 16 }] };
    const png = bakeSharpMap(map(n, n, [layer("Ground", grid((x) => (x === 8 ? 1 : 0))), layer("Collisions", grid((x) => (x === 8 ? 0 : 1))), portal]), new TilesetImages(dir))!;
    const image = decodePng(png);
    expect(image.data[(4 * image.width + 25 * 8) * 4 + 3]).toBe(255);
  });

  test("a spot of a map is that piece alone, moved in from an edge it would hang over", () => {
    const columns = (n: number) => Array.from({ length: n * n }, (_, k) => (k % n === 40 ? 2 : 1)), big = { ...map(50, 50, [layer("Ground", columns(50)), layer("Collisions", new Array(2500).fill(2))]), tilewidth: 16 };
    const spot = (x: number, y: number, wide: number) => bakeSpot(big, new TilesetImages(dir), { x, y, wide });
    const png = spot(38 * 16, 5 * 16, 4 * 16)!;
    expect(decodePng(png)).toMatchObject({ width: 32, height: 32 });
    expect([at(png, 2, 2), at(png, 18, 2)]).toEqual([[200, 0, 0], [0, 0, 200]]);
    // (the last four columns: 46 to 49)
    expect(at(spot(49 * 16, 0, 4 * 16)!, 18, 2)).toEqual([200, 0, 0]);
    expect(decodePng(spot(0, 0, 999_999)!).width).toBe(256);
    expect([spot(-5, 0, 64), spot(9999, 0, 64), spot(NaN, 0, 64), spot(0, 0, NaN)]).toEqual([null, null, null, null]);
  });

  test("a larger map has smaller tiles, and one too large has no sharp image", () => {
    const wide = (w: number) => bakeSharpMap(map(w, 1, [layer("Ground", new Array(w).fill(1))]), new TilesetImages(dir));
    expect(decodePng(wide(1000)!).width).toBe(4000);
    expect(wide(5000)).toBeNull();
  });
});
