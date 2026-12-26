// Converts WoW Forever CASC formats (split ADT, MD21+SKIN, modern WMO) into Classic 1.12-compatible
// buffers so benilla-formats / flats-racer-web can decode them without modifying the Wasm engine.

export function listChunks(buf, leMagic = true) {
  const out = [];
  for (let p = 0; p + 8 <= buf.length;) {
    const magic = leMagic
      ? String.fromCharCode(buf[p + 3], buf[p + 2], buf[p + 1], buf[p])
      : String.fromCharCode(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
    const size = buf.readUInt32LE(p + 4);
    if (p + 8 + size > buf.length) break;
    out.push({ magic, off: p + 8, size, rawOff: p });
    p += 8 + size;
  }
  return out;
}

function makeChunk(magic, body) {
  const hdr = Buffer.allocUnsafe(8);
  hdr[0] = magic.charCodeAt(3);
  hdr[1] = magic.charCodeAt(2);
  hdr[2] = magic.charCodeAt(1);
  hdr[3] = magic.charCodeAt(0);
  hdr.writeUInt32LE(body.length, 4);
  return Buffer.concat([hdr, body]);
}

function buildStringTable(strings) {
  const bufs = [];
  const offsets = [];
  let off = 0;
  for (const s of strings) {
    const b = Buffer.from(s + '\0', 'utf8');
    offsets.push(off);
    bufs.push(b);
    off += b.length;
  }
  return { blob: Buffer.concat(bufs), offsets };
}

export function convertSplitAdt(rootBuf, obj0Buf, tex0Buf, { isM2Readable, isWmoReadable } = {}) {
  const rootChunks = listChunks(rootBuf);
  const objChunks = obj0Buf ? listChunks(obj0Buf) : [];
  const texChunks = tex0Buf ? listChunks(tex0Buf) : [];

  // 1. Textures from _tex0 MDID (u32 FDIDs) or MTEX
  const texFdidList = [];
  const mdid = texChunks.find(c => c.magic === 'MDID');
  if (mdid) {
    for (let p = mdid.off; p + 4 <= mdid.off + mdid.size; p += 4) {
      texFdidList.push(tex0Buf.readUInt32LE(p));
    }
  }
  const texPaths = texFdidList.map(f => `wowf\\tex\\${f}.blp`);
  const mtexChunk = texChunks.find(c => c.magic === 'MTEX');
  const mtexBody = texPaths.length
    ? buildStringTable(texPaths).blob
    : (mtexChunk ? tex0Buf.subarray(mtexChunk.off, mtexChunk.off + mtexChunk.size) : Buffer.alloc(0));

  // 2. Doodads (MDDF) and WMOs (MODF) from _obj0
  const mddfChunk = objChunks.find(c => c.magic === 'MDDF');
  const modfChunk = objChunks.find(c => c.magic === 'MODF');

  const m2Fdids = new Map(); // fdid -> new index
  const m2List = [];
  const mddfOut = [];
  if (mddfChunk) {
    for (let p = mddfChunk.off; p + 36 <= mddfChunk.off + mddfChunk.size; p += 36) {
      const nameId = obj0Buf.readUInt32LE(p);
      const flags = obj0Buf.readUInt16LE(p + 34);
      if (!(flags & 0x40)) continue; // non-FDID fallback skipped for now
      if (isM2Readable && !isM2Readable(nameId)) continue;
      let idx = m2Fdids.get(nameId);
      if (idx === undefined) {
        idx = m2List.length;
        m2Fdids.set(nameId, idx);
        m2List.push(`wowf\\m2\\${nameId}.m2`);
      }
      const entry = Buffer.from(obj0Buf.subarray(p, p + 36));
      entry.writeUInt32LE(idx, 0);
      entry.writeUInt16LE(flags & ~0x40, 34);
      mddfOut.push(entry);
    }
  }

  const wmoFdids = new Map();
  const wmoList = [];
  const modfOut = [];
  if (modfChunk) {
    for (let p = modfChunk.off; p + 64 <= modfChunk.off + modfChunk.size; p += 64) {
      const nameId = obj0Buf.readUInt32LE(p);
      const flags = obj0Buf.readUInt16LE(p + 56);
      if (!(flags & 0x8)) continue;
      if (isWmoReadable && !isWmoReadable(nameId)) continue;
      let idx = wmoFdids.get(nameId);
      if (idx === undefined) {
        idx = wmoList.length;
        wmoFdids.set(nameId, idx);
        wmoList.push(`wowf\\wmo\\${nameId}.wmo`);
      }
      const entry = Buffer.from(obj0Buf.subarray(p, p + 64));
      entry.writeUInt32LE(idx, 0);
      entry.writeUInt16LE(flags & ~0x8, 56);
      modfOut.push(entry);
    }
  }

  const mmdxTbl = buildStringTable(m2List);
  const mmidBuf = Buffer.allocUnsafe(mmdxTbl.offsets.length * 4);
  mmdxTbl.offsets.forEach((o, i) => mmidBuf.writeUInt32LE(o, i * 4));

  const mwmoTbl = buildStringTable(wmoList);
  const mwidBuf = Buffer.allocUnsafe(mwmoTbl.offsets.length * 4);
  mwmoTbl.offsets.forEach((o, i) => mwidBuf.writeUInt32LE(o, i * 4));

  // 3. MCNKs: merge root MCNK (MCVT, MCNR, MCLQ) with tex0 MCNK (MCLY, MCAL, MCSH)
  const rootMcnks = rootChunks.filter(c => c.magic === 'MCNK');
  const texMcnks = texChunks.filter(c => c.magic === 'MCNK');
  const mcnkOut = [];
  for (let i = 0; i < rootMcnks.length; i++) {
    const rc = rootMcnks[i];
    const hdr = Buffer.from(rootBuf.subarray(rc.off, rc.off + 128));
    const rSubs = listChunks(rootBuf.subarray(rc.off + 128, rc.off + rc.size));
    const tSubs = texMcnks[i]
      ? listChunks(tex0Buf.subarray(texMcnks[i].off, texMcnks[i].off + texMcnks[i].size))
      : [];

    const mcvt = rSubs.find(s => s.magic === 'MCVT');
    const mcnr = rSubs.find(s => s.magic === 'MCNR');
    const mclq = rSubs.find(s => s.magic === 'MCLQ');
    const mcly = tSubs.find(s => s.magic === 'MCLY');
    const mcal = tSubs.find(s => s.magic === 'MCAL');
    const mcsh = tSubs.find(s => s.magic === 'MCSH') || rSubs.find(s => s.magic === 'MCSH');

    const subBufs = [];
    let rel = 8 + 128; // relative to MCNK chunk start (including 8-byte MCNK header)
    const zeroOffs = [0x14, 0x18, 0x1c, 0x20, 0x24, 0x28, 0x2c, 0x30, 0x58, 0x60, 0x64];
    for (const o of zeroOffs) hdr.writeUInt32LE(0, o);
    hdr.writeUInt32LE(0, 0x0c); // nLayers

    const pushSub = (magic, srcBuf, sub) => {
      if (!sub) return 0;
      const body = srcBuf.subarray(sub.off, sub.off + sub.size);
      const chunk = makeChunk(magic, body);
      const start = rel;
      subBufs.push(chunk);
      rel += chunk.length;
      return start;
    };

    if (mcvt) hdr.writeUInt32LE(pushSub('MCVT', rootBuf.subarray(rc.off + 128, rc.off + rc.size), mcvt), 0x14);
    if (mcnr) hdr.writeUInt32LE(pushSub('MCNR', rootBuf.subarray(rc.off + 128, rc.off + rc.size), mcnr), 0x18);
    if (mcly) {
      hdr.writeUInt32LE(pushSub('MCLY', tex0Buf.subarray(texMcnks[i].off, texMcnks[i].off + texMcnks[i].size), mcly), 0x1c);
      hdr.writeUInt32LE(Math.floor(mcly.size / 16), 0x0c);
    }
    if (mcsh) {
      hdr.writeUInt32LE(pushSub('MCSH', mcsh === tSubs.find(s => s.magic === 'MCSH') ? tex0Buf.subarray(texMcnks[i].off, texMcnks[i].off + texMcnks[i].size) : rootBuf.subarray(rc.off + 128, rc.off + rc.size), mcsh), 0x2c);
      hdr.writeUInt32LE(mcsh.size, 0x30);
    }
    if (mcal) {
      hdr.writeUInt32LE(pushSub('MCAL', tex0Buf.subarray(texMcnks[i].off, texMcnks[i].off + texMcnks[i].size), mcal), 0x24);
      hdr.writeUInt32LE(8 + mcal.size, 0x28);
    }
    if (mclq) {
      hdr.writeUInt32LE(pushSub('MCLQ', rootBuf.subarray(rc.off + 128, rc.off + rc.size), mclq), 0x60);
      hdr.writeUInt32LE(8 + mclq.size, 0x64);
    }

    mcnkOut.push(makeChunk('MCNK', Buffer.concat([hdr, ...subBufs])));
  }

  const mver = Buffer.allocUnsafe(4);
  mver.writeUInt32LE(18, 0);
  const mhdr = Buffer.alloc(64);

  return {
    adt: Buffer.concat([
      makeChunk('MVER', mver),
      makeChunk('MHDR', mhdr),
      makeChunk('MTEX', mtexBody),
      makeChunk('MMDX', mmdxTbl.blob),
      makeChunk('MMID', mmidBuf),
      makeChunk('MWMO', mwmoTbl.blob),
      makeChunk('MWID', mwidBuf),
      makeChunk('MDDF', Buffer.concat(mddfOut)),
      makeChunk('MODF', Buffer.concat(modfOut)),
      ...mcnkOut,
    ]),
    texFdids: texFdidList,
    m2Fdids: [...m2Fdids.keys()],
    wmoFdids: [...wmoFdids.keys()],
  };
}

export function convertMd21ToMd20(m2Buf, skin0Buf) {
  const chunks = listChunks(m2Buf, false);
  const md21 = chunks.find(c => c.magic === 'MD21');
  if (!md21) throw new Error('Missing MD21 chunk');
  const b = m2Buf.subarray(md21.off, md21.off + md21.size);
  const sfid = chunks.find(c => c.magic === 'SFID');
  const txid = chunks.find(c => c.magic === 'TXID');
  const skinFdids = [];
  if (sfid) {
    for (let p = sfid.off; p + 4 <= sfid.off + sfid.size; p += 4) skinFdids.push(m2Buf.readUInt32LE(p));
  }
  const texFdids = [];
  if (txid) {
    for (let p = txid.off; p + 4 <= txid.off + txid.size; p += 4) texFdids.push(m2Buf.readUInt32LE(p));
  }
  if (!skin0Buf) return { skinFdids, texFdids };

  // Read arrays from MD21 header
  const arr = o => [b.readUInt32LE(o), b.readUInt32LE(o + 4)];
  const [nVerts, ofsVerts] = arr(0x3c);
  const [nTex, ofsTex] = arr(0x50);
  const [nRFlags, ofsRFlags] = arr(0x70);
  const [nTexLkp, ofsTexLkp] = arr(0x80);
  const [nTexUnitLkp, ofsTexUnitLkp] = arr(0x88);
  const [nTranspLkp, ofsTranspLkp] = arr(0x90);
  const [nTexAnimLkp, ofsTexAnimLkp] = arr(0x98);
  const boundsBytes = b.subarray(0xa0, 0xd8); // 56 bytes: bounding + collision
  const [nBTri, ofsBTri] = arr(0xd8);
  const [nBVert, ofsBVert] = arr(0xe0);
  const [nBNorm, ofsBNorm] = arr(0xe8);

  // Build MD20 v256 (header = 336 bytes = 0x150)
  const parts = [];
  let cursor = 0x150;
  const hdr = Buffer.alloc(0x150);
  hdr.write('MD20', 0, 'ascii');
  hdr.writeUInt32LE(256, 4);
  hdr.writeUInt32LE(b.readUInt32LE(0x10), 0x10); // flags
  boundsBytes.copy(hdr, 0xb4); // in v256: 0x08 name, 0x10 flags, 0x14 global, 0x1c anim, 0x24 animLkp, 0x2c playAnimLkp, 0x34 bones, 0x3c keyBone, 0x44 verts, 0x4c views, 0x54 colors, 0x5c tex, 0x64 transp, 0x6c flip, 0x74 texAnim, 0x7c colRepl, 0x84 rflags, 0x8c boneLkp, 0x94 texLkp, 0x9c texUnitLkp, 0xa4 transpLkp, 0xac texAnimLkp, 0xb4 bounds(56), 0xec bTri, 0xf4 bVert, 0xfc bNorm

  const pushSlice = (hdrOff, count, srcOff, elemSize) => {
    hdr.writeUInt32LE(count, hdrOff);
    if (!count) { hdr.writeUInt32LE(0, hdrOff + 4); return; }
    hdr.writeUInt32LE(cursor, hdrOff + 4);
    const slice = Buffer.from(b.subarray(srcOff, srcOff + count * elemSize));
    parts.push(slice);
    cursor += slice.length;
  };

  pushSlice(0x44, nVerts, ofsVerts, 48);
  pushSlice(0x84, nRFlags, ofsRFlags, 4);
  pushSlice(0x94, nTexLkp, ofsTexLkp, 2);
  pushSlice(0x9c, nTexUnitLkp, ofsTexUnitLkp, 2);
  pushSlice(0xa4, nTranspLkp, ofsTranspLkp, 2);
  pushSlice(0xac, nTexAnimLkp, ofsTexAnimLkp, 2);
  pushSlice(0xec, nBTri, ofsBTri, 2);
  pushSlice(0xf4, nBVert, ofsBVert, 12);
  pushSlice(0xfc, nBNorm, ofsBNorm, 12);

  // Textures: 16 bytes each + filename strings
  if (nTex) {
    const texTable = Buffer.alloc(nTex * 16);
    const texStrings = [];
    let strCursor = cursor + texTable.length;
    for (let i = 0; i < nTex; i++) {
      const sOff = ofsTex + i * 16;
      const type = b.readUInt32LE(sOff);
      const flags = b.readUInt32LE(sOff + 4);
      texTable.writeUInt32LE(type, i * 16);
      texTable.writeUInt32LE(flags, i * 16 + 4);
      let name = '';
      if (texFdids[i]) name = `wowf\\tex\\${texFdids[i]}.blp`;
      else {
        const fnLen = b.readUInt32LE(sOff + 8);
        const fnOff = b.readUInt32LE(sOff + 12);
        if (fnLen > 1 && fnOff + fnLen <= b.length) name = b.subarray(fnOff, fnOff + fnLen - 1).toString('utf8');
      }
      const strBuf = Buffer.from(name + '\0', 'utf8');
      texTable.writeUInt32LE(strBuf.length, i * 16 + 8);
      texTable.writeUInt32LE(strCursor, i * 16 + 12);
      texStrings.push(strBuf);
      strCursor += strBuf.length;
    }
    hdr.writeUInt32LE(nTex, 0x5c);
    hdr.writeUInt32LE(cursor, 0x60);
    parts.push(texTable, ...texStrings);
    cursor = strCursor;
  }

  // Embed SKIN #0 as views[0] (44 bytes: 5 M2Arrays + u32 lod)
  if (skin0Buf.subarray(0, 4).toString('ascii') !== 'SKIN') throw new Error('Invalid SKIN magic');
  const sArr = o => [skin0Buf.readUInt32LE(o), skin0Buf.readUInt32LE(o + 4)];
  const [nIdx, ofsIdx] = sArr(0x04);
  const [nTri, ofsTri] = sArr(0x0c);
  const [nProp, ofsProp] = sArr(0x14);
  const [nSub, ofsSub] = sArr(0x1c);
  const [nBat, ofsBat] = sArr(0x24);

  const viewHdr = Buffer.alloc(44);
  hdr.writeUInt32LE(1, 0x4c);
  hdr.writeUInt32LE(cursor, 0x50);
  parts.push(viewHdr);
  cursor += 44;

  const pushSkinSlice = (vhOff, count, srcOff, size) => {
    viewHdr.writeUInt32LE(count, vhOff);
    if (!count) { viewHdr.writeUInt32LE(0, vhOff + 4); return; }
    viewHdr.writeUInt32LE(cursor, vhOff + 4);
    const slice = Buffer.from(skin0Buf.subarray(srcOff, srcOff + count * size));
    parts.push(slice);
    cursor += slice.length;
  };
  pushSkinSlice(0x00, nIdx, ofsIdx, 2);
  pushSkinSlice(0x08, nTri, ofsTri, 2);
  pushSkinSlice(0x10, nProp, ofsProp, 4);

  // SkinSection: modern is 48 bytes, v256 is 32 bytes (first 32 bytes match!)
  if (nSub) {
    viewHdr.writeUInt32LE(nSub, 0x18);
    viewHdr.writeUInt32LE(cursor, 0x1c);
    const subOut = Buffer.alloc(nSub * 32);
    for (let i = 0; i < nSub; i++) {
      skin0Buf.copy(subOut, i * 32, ofsSub + i * 48, ofsSub + i * 48 + 32);
    }
    parts.push(subOut);
    cursor += subOut.length;
  }
  pushSkinSlice(0x20, nBat, ofsBat, 24);
  viewHdr.writeUInt32LE(256, 40);

  return { buf: Buffer.concat([hdr, ...parts]), skinFdids, texFdids };
}

export function convertModernWmoRoot(wmoBuf) {
  const chunks = listChunks(wmoBuf);
  const gfid = chunks.find(c => c.magic === 'GFID');
  const groupFdids = [];
  if (gfid) {
    for (let p = gfid.off; p + 4 <= gfid.off + gfid.size; p += 4) groupFdids.push(wmoBuf.readUInt32LE(p));
  }
  const texFdids = [];
  const motxChunk = chunks.find(c => c.magic === 'MOTX');
  const momtChunk = chunks.find(c => c.magic === 'MOMT');
  const motxEmpty = !motxChunk || motxChunk.size === 0;

  // If MOTX is empty, MOMT texture_1/2/3 fields are FDIDs directly
  const outChunks = [];
  let newMotx = null;
  let newMomt = null;
  if (motxEmpty && momtChunk) {
    const momt = Buffer.from(wmoBuf.subarray(momtChunk.off, momtChunk.off + momtChunk.size));
    const texStrings = [];
    const fdidToOff = new Map();
    let off = 0;
    const addTex = fdid => {
      if (!fdid) return 0;
      let o = fdidToOff.get(fdid);
      if (o === undefined) {
        o = off;
        fdidToOff.set(fdid, o);
        texFdids.push(fdid);
        const b = Buffer.from(`wowf\\tex\\${fdid}.blp\0`, 'utf8');
        texStrings.push(b);
        off += b.length;
      }
      return o;
    };
    for (let p = 0; p + 64 <= momt.length; p += 64) {
      const t1 = momt.readUInt32LE(p + 12);
      momt.writeUInt32LE(addTex(t1), p + 12);
    }
    newMotx = Buffer.concat(texStrings);
    newMomt = momt;
  }

  for (const c of chunks) {
    if (c.magic === 'GFID') continue;
    if (c.magic === 'MOTX' && newMotx) { outChunks.push(makeChunk('MOTX', newMotx)); continue; }
    if (c.magic === 'MOMT' && newMomt) { outChunks.push(makeChunk('MOMT', newMomt)); continue; }
    outChunks.push(wmoBuf.subarray(c.rawOff, c.off + c.size));
  }
  if (motxEmpty && !motxChunk && newMotx) {
    outChunks.splice(2, 0, makeChunk('MOTX', newMotx));
  }
  return { buf: Buffer.concat(outChunks), groupFdids, texFdids };
}
