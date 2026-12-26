// Extracts high-res Zephras Isle heightmap (576x512 = 64x64/tile) from exported ADTs
// and 4608x4096 (512px/tile) stitched minimap PNG from WoW Forever CASC WDT 7198644.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import init, { SceneTexture } from '../pkg/flats_racer_web.js';
import { WowfCasc } from './wowf-casc.mjs';

const TX0 = 25, TX1 = 33, TY0 = 22, TY1 = 29;
const TILES_X = TX1 - TX0 + 1; // 9
const TILES_Y = TY1 - TY0 + 1; // 8
const TILE_H_RES = 128; // 128x128 height samples per tile (full ADT MCVT resolution) -> 1152x1024
const TILE_IMG_RES = 512; // 512x512 minimap per tile -> 4608x4096

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writePng(outPath, width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, data) => {
    const b = Buffer.allocUnsafe(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 4, 'ascii');
    data.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  fs.writeFileSync(outPath, Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]));
}

function sampleAdtHeights(buf, grid, tx, ty, gridW) {
  let pos = 0;
  let mcnkIdx = 0;
  const baseGx = (tx - TX0) * TILE_H_RES;
  const baseGy = (ty - TY0) * TILE_H_RES;
  while (pos + 8 <= buf.length) {
    const id = buf.subarray(pos, pos + 4).reverse().toString('ascii');
    const size = buf.readUInt32LE(pos + 4);
    const dataOff = pos + 8;
    if (id === 'MCNK' && mcnkIdx < 256) {
      const cy = Math.floor(mcnkIdx / 16);
      const cx = mcnkIdx % 16;
      const baseZ = buf.readFloatLE(dataOff + 0x70);
      // Scan subchunks inside MCNK for MCVT
      let sub = dataOff + 128;
      const end = dataOff + size;
      while (sub + 8 <= end) {
        const sid = buf.subarray(sub, sub + 4).reverse().toString('ascii');
        const ssize = buf.readUInt32LE(sub + 4);
        if (sid === 'MCVT' && ssize >= 145 * 4) {
          // 9x9 outer vertices in 145 floats (rows of 9, 8, 9, 8...)
          // Sample 8x8 per chunk -> 128x128 per tile (full ADT resolution)
          for (let ly = 0; ly < 8; ly++) {
            const r = ly;
            for (let lx = 0; lx < 8; lx++) {
              const c = lx;
              const vIdx = r * 17 + c;
              const h = baseZ + buf.readFloatLE(sub + 8 + vIdx * 4);
              const gx = baseGx + cx * 8 + lx;
              const gy = baseGy + cy * 8 + ly;
              grid[gy * gridW + gx] = Math.round(h * 100) / 100;
            }
          }
          break;
        }
        sub += 8 + ssize;
      }
      mcnkIdx++;
    }
    pos = dataOff + size;
  }
}

async function main() {
  await init(fs.readFileSync(path.resolve('browser/pkg/flats_racer_web_bg.wasm')));

  // 1. High-res 576x512 heightmap from exported ADTs
  const gridW = TILES_X * TILE_H_RES;
  const gridH = TILES_Y * TILE_H_RES;
  const heights = new Array(gridW * gridH).fill(-3286);
  const adtDir = path.resolve('runtime/browser/wowf/zephras');
  for (let ty = TY0; ty <= TY1; ty++) {
    for (let tx = TX0; tx <= TX1; tx++) {
      const p = path.join(adtDir, `zephras_${tx}_${ty}.adt`);
      if (fs.existsSync(p)) {
        sampleAdtHeights(fs.readFileSync(p), heights, tx, ty, gridW);
      }
    }
  }
  let minH = Infinity, maxH = -Infinity;
  for (const h of heights) {
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  fs.writeFileSync(path.resolve('browser/zephras-heightmap.json'), JSON.stringify({
    mapId: 2991, wdtFdid: 7198644, tx0: TX0, tx1: TX1, ty0: TY0, ty1: TY1,
    gridW, gridH, minH, maxH, heights,
  }));
  console.log(`Wrote browser/zephras-heightmap.json (${gridW}x${gridH}, minH=${minH}, maxH=${maxH})`);

  // 2. High-res 4608x4096 minimap PNG from WDT 7198644 MAID slot 5
  const casc = new WowfCasc();
  const wdt = casc.readByFdid(7198644);
  let pos = 0, maidOff = -1;
  while (pos + 8 <= wdt.length) {
    const id = wdt.subarray(pos, pos + 4).reverse().toString('ascii');
    const size = wdt.readUInt32LE(pos + 4);
    if (id === 'MAID') { maidOff = pos + 8; break; }
    pos += 8 + size;
  }
  if (maidOff < 0) throw new Error('MAID not found in WDT 7198644');

  const imgW = TILES_X * TILE_IMG_RES;
  const imgH = TILES_Y * TILE_IMG_RES;
  const rgba = new Uint8Array(imgW * imgH * 4);
  let stitched = 0;
  for (let ty = TY0; ty <= TY1; ty++) {
    for (let tx = TX0; tx <= TX1; tx++) {
      const fdid = wdt.readUInt32LE(maidOff + (ty * 64 + tx) * 32 + 5 * 4);
      if (!fdid) continue;
      const blp = casc.readByFdid(fdid);
      if (!blp || blp.subarray(0, 4).toString('ascii') !== 'BLP2') continue;
      const tex = new SceneTexture(blp);
      try {
        const meta = JSON.parse(tex.metadata());
        const px = tex.rgba();
        const ox = (tx - TX0) * TILE_IMG_RES;
        const oy = (ty - TY0) * TILE_IMG_RES;
        for (let y = 0; y < Math.min(TILE_IMG_RES, meta.height); y++) {
          const srcOff = y * meta.width * 4;
          const dstOff = ((oy + y) * imgW + ox) * 4;
          rgba.set(px.subarray(srcOff, srcOff + Math.min(TILE_IMG_RES, meta.width) * 4), dstOff);
        }
        stitched++;
      } finally { tex.free(); }
    }
  }
  writePng(path.resolve('browser/zephras-minimap.png'), imgW, imgH, rgba);
  console.log(`Wrote browser/zephras-minimap.png (${imgW}x${imgH}, stitched ${stitched} tiles)`);
}

main();
