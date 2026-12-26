// Exports WoW Forever CASC regions (Zephras Isle, The Riverglades) into 1.12-compatible
// runtime/browser/wowf/ assets (never committed).
import fs from 'node:fs';
import path from 'node:path';
import { WowfCasc } from './wowf-casc.mjs';
import { convertSplitAdt, convertMd21ToMd20, convertModernWmoRoot, listChunks } from './wowf-convert.mjs';

const OUT_DIR = path.resolve('runtime/browser/wowf');
const SITES = [
  { id: 'zephras', label: 'Zephras Isle', mapId: 2991, wdtFdid: 7198644, tx: [25, 33], ty: [22, 29] },
  { id: 'riverglades', label: 'The Riverglades', mapId: 0, wdtFdid: 775971, tx: [37, 43], ty: [44, 49] },
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function main() {
  const casc = new WowfCasc();
  ensureDir(path.join(OUT_DIR, 'm2'));
  ensureDir(path.join(OUT_DIR, 'wmo'));
  ensureDir(path.join(OUT_DIR, 'tex'));

  const m2Cache = new Map(); // fdid -> boolean (converted & written)
  const wmoCache = new Map(); // fdid -> boolean
  const texWritten = new Set();

  const writeTex = fdid => {
    if (!fdid || texWritten.has(fdid)) return;
    texWritten.add(fdid);
    try {
      const b = casc.readByFdid(fdid);
      if (b && b.length >= 4 && b.subarray(0, 4).toString('ascii') === 'BLP2') {
        fs.writeFileSync(path.join(OUT_DIR, 'tex', `${fdid}.blp`), b);
      }
    } catch {}
  };

  const ensureM2 = fdid => {
    if (m2Cache.has(fdid)) return m2Cache.get(fdid);
    let ok = false;
    try {
      const m2Buf = casc.readByFdid(fdid);
      if (m2Buf) {
        const meta = convertMd21ToMd20(m2Buf);
        if (meta.skinFdids.length) {
          const skin0 = casc.readByFdid(meta.skinFdids[0]);
          if (skin0) {
            const conv = convertMd21ToMd20(m2Buf, skin0);
            fs.writeFileSync(path.join(OUT_DIR, 'm2', `${fdid}.m2`), conv.buf);
            conv.texFdids.forEach(writeTex);
            ok = true;
          }
        }
      }
    } catch {}
    m2Cache.set(fdid, ok);
    return ok;
  };

  const ensureWmo = fdid => {
    if (wmoCache.has(fdid)) return wmoCache.get(fdid);
    let ok = false;
    try {
      const wmoBuf = casc.readByFdid(fdid);
      if (wmoBuf && wmoBuf.subarray(0, 4).toString('ascii') === 'REVM') {
        const conv = convertModernWmoRoot(wmoBuf);
        const groups = [];
        for (let i = 0; i < conv.groupFdids.length; i++) {
          const gb = casc.readByFdid(conv.groupFdids[i]);
          if (gb && gb.subarray(0, 4).toString('ascii') === 'REVM') {
            groups.push({ idx: i, buf: gb });
          }
        }
        if (groups.length === conv.groupFdids.length && groups.length > 0) {
          fs.writeFileSync(path.join(OUT_DIR, 'wmo', `${fdid}.wmo`), conv.buf);
          for (const g of groups) {
            const suffix = String(g.idx).padStart(3, '0');
            fs.writeFileSync(path.join(OUT_DIR, 'wmo', `${fdid}_${suffix}.wmo`), g.buf);
          }
          conv.texFdids.forEach(writeTex);
          ok = true;
        }
      }
    } catch {}
    wmoCache.set(fdid, ok);
    return ok;
  };

  const manifestSites = [];
  for (const site of SITES) {
    const siteDir = path.join(OUT_DIR, site.id);
    ensureDir(siteDir);
    const wdt = casc.readByFdid(site.wdtFdid);
    const maid = listChunks(wdt).find(c => c.magic === 'MAID');
    if (!maid) throw new Error(`No MAID in WDT ${site.wdtFdid}`);

    const tiles = [];
    let totalDoodads = 0, totalWmos = 0;
    for (let ty = site.ty[0]; ty <= site.ty[1]; ty++) {
      for (let tx = site.tx[0]; tx <= site.tx[1]; tx++) {
        const b = maid.off + (ty * 64 + tx) * 32;
        const rootFdid = wdt.readUInt32LE(b);
        const obj0Fdid = wdt.readUInt32LE(b + 4);
        const tex0Fdid = wdt.readUInt32LE(b + 12);
        const minimapFdid = wdt.readUInt32LE(b + 28);
        if (!rootFdid) continue;

        let rootBuf, obj0Buf = null, tex0Buf = null;
        try { rootBuf = casc.readByFdid(rootFdid); } catch { continue; }
        if (!rootBuf) continue;
        if (obj0Fdid) try { obj0Buf = casc.readByFdid(obj0Fdid); } catch {}
        if (tex0Fdid) try { tex0Buf = casc.readByFdid(tex0Fdid); } catch {}

        const conv = convertSplitAdt(rootBuf, obj0Buf, tex0Buf, {
          isM2Readable: ensureM2,
          isWmoReadable: ensureWmo,
        });
        conv.texFdids.forEach(writeTex);
        const adtName = `${site.id}_${tx}_${ty}.adt`;
        fs.writeFileSync(path.join(siteDir, adtName), conv.adt);

        let hasMinimap = false;
        if (minimapFdid) {
          try {
            const mb = casc.readByFdid(minimapFdid);
            if (mb && mb.subarray(0, 4).toString('ascii') === 'BLP2') {
              fs.writeFileSync(path.join(siteDir, `map${tx}_${ty}.blp`), mb);
              hasMinimap = true;
            }
          } catch {}
        }

        totalDoodads += conv.m2Fdids.length;
        totalWmos += conv.wmoFdids.length;
        tiles.push({ tx, ty, file: adtName, hasMinimap, m2s: conv.m2Fdids.length, wmos: conv.wmoFdids.length });
      }
    }
    manifestSites.push({ ...site, tileCount: tiles.length, tiles });
    console.log(`Exported ${site.label}: ${tiles.length} tiles (m2 refs=${totalDoodads}, wmo refs=${totalWmos})`);
  }

  const summary = {
    build: casc.build['Build Key'],
    version: casc.build.Version,
    sites: manifestSites,
    counts: {
      m2: [...m2Cache.values()].filter(Boolean).length,
      wmo: [...wmoCache.values()].filter(Boolean).length,
      tex: texWritten.size,
    },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(summary, null, 2));
  console.log('Done:', summary.counts);
  casc.close();
}

main();
