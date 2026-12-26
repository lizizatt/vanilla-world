// Standalone local WoW Forever CASC reader (side-project tool; never shipped in browser bundle).
// Reads .build.info -> build config -> Data/data/*.idx + data.* -> BLTE -> encoding -> root (TSFM).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_WOW_DIR = 'C:\\Program Files (x86)\\World of Warcraft';

function parseBuildInfo(wowDir) {
  const text = fs.readFileSync(path.join(wowDir, '.build.info'), 'utf8');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const headers = lines[0].split('|').map(h => h.split('!')[0]);
  const rows = lines.slice(1).map(line => {
    const cols = line.split('|');
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cols[i] ?? ''; });
    return obj;
  });
  return rows.find(r => r.Product === 'wowf' && r.Active === '1') ?? rows.find(r => r.Active === '1') ?? rows[0];
}

function parseBuildConfig(dataDir, buildKey) {
  const p = path.join(dataDir, 'config', buildKey.slice(0, 2), buildKey.slice(2, 4), buildKey);
  const cfg = {};
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([a-z0-9-]+)\s*=\s*(.+)$/);
    if (m) cfg[m[1]] = m[2].trim().split(/\s+/);
  }
  return cfg;
}

function loadIndices(dataDir) {
  const dir = path.join(dataDir, 'data');
  const idxFiles = fs.readdirSync(dir).filter(f => f.endsWith('.idx')).sort();
  const index = new Map();
  for (const f of idxFiles) {
    const buf = fs.readFileSync(path.join(dir, f));
    const entriesSize = buf.readUInt32LE(0x20);
    const keyBytes = buf[14] || 9;
    const offsetBytes = buf[13] || 5;
    const sizeBytes = buf[12] || 4;
    const offsetBits = buf[15] || 30;
    const stride = keyBytes + offsetBytes + sizeBytes;
    const count = Math.floor(entriesSize / stride);
    const offMask = 1 << offsetBits;
    let pos = 0x28;
    for (let i = 0; i < count; i++, pos += stride) {
      const keyHex = buf.subarray(pos, pos + keyBytes).toString('hex');
      const offHi = buf[pos + keyBytes];
      const offLo = buf.readUInt32BE(pos + keyBytes + 1);
      const packed = offHi * 0x100000000 + offLo;
      index.set(keyHex, {
        archive: Math.floor(packed / offMask),
        offset: packed % offMask,
        size: buf.readUInt32LE(pos + keyBytes + offsetBytes),
      });
    }
  }
  return index;
}

function decodeBlte(blte) {
  if (blte.length < 8 || blte.subarray(0, 4).toString('ascii') !== 'BLTE') {
    throw new Error(`Invalid BLTE magic: ${blte.subarray(0, 4).toString('hex')}`);
  }
  const hdrSize = blte.readUInt32BE(4);
  if (hdrSize === 0) {
    const mode = String.fromCharCode(blte[8]);
    if (mode === 'N') return blte.subarray(9);
    if (mode === 'Z') return zlib.inflateSync(blte.subarray(9));
    if (mode === 'E') throw Object.assign(new Error('Encrypted BLTE block'), { code: 'ENCRYPTED' });
    throw new Error(`Unsupported BLTE mode: ${mode}`);
  }
  const chunkCount = blte.readUInt32BE(8) & 0x00ffffff;
  const out = [];
  let dataPos = hdrSize;
  for (let i = 0; i < chunkCount; i++) {
    const compSize = blte.readUInt32BE(12 + i * 24);
    const mode = String.fromCharCode(blte[dataPos]);
    const payload = blte.subarray(dataPos + 1, dataPos + compSize);
    if (mode === 'N') out.push(payload);
    else if (mode === 'Z') out.push(zlib.inflateSync(payload));
    else if (mode === 'E') throw Object.assign(new Error('Encrypted BLTE chunk'), { code: 'ENCRYPTED' });
    else throw new Error(`Unsupported BLTE chunk mode: ${mode}`);
    dataPos += compSize;
  }
  return Buffer.concat(out);
}

export class WowfCasc {
  constructor(wowDir = process.env.WOWF_DIR || DEFAULT_WOW_DIR) {
    this.wowDir = wowDir;
    this.dataDir = path.join(wowDir, 'Data');
    this.archiveDir = path.join(this.dataDir, 'data');
    this.fds = new Map();

    const build = parseBuildInfo(wowDir);
    if (!build) throw new Error(`No active build in ${wowDir}\\.build.info`);
    this.build = build;
    this.config = parseBuildConfig(this.dataDir, build['Build Key']);
    this.index = loadIndices(this.dataDir);

    const encEKey = this.config.encoding[1] || this.config.encoding[0];
    this.encBuf = this.readByEKeyHex(encEKey);
    this._parseEncodingHeader();

    const rootCKey = Buffer.from(this.config.root[0], 'hex');
    const rootEKey = this.findEKeyForCKey(rootCKey);
    if (!rootEKey) throw new Error('Root CKey not found in encoding');
    this.rootBuf = this.readByEKey(rootEKey);
    this.fdidToCKey = this._parseRoot(this.rootBuf);
  }

  _getFd(archive) {
    let fd = this.fds.get(archive);
    if (fd === undefined) {
      fd = fs.openSync(path.join(this.archiveDir, `data.${String(archive).padStart(3, '0')}`), 'r');
      this.fds.set(archive, fd);
    }
    return fd;
  }

  readByEKeyHex(ekeyHex) {
    const loc = this.index.get(ekeyHex.slice(0, 18));
    if (!loc) return null;
    const raw = Buffer.allocUnsafe(loc.size);
    fs.readSync(this._getFd(loc.archive), raw, 0, loc.size, loc.offset);
    return decodeBlte(raw.subarray(30));
  }

  readByEKey(ekeyBuf) {
    return this.readByEKeyHex(ekeyBuf.subarray(0, 9).toString('hex'));
  }

  _parseEncodingHeader() {
    const b = this.encBuf;
    if (b.subarray(0, 2).toString('ascii') !== 'EN') throw new Error('Invalid encoding magic');
    this.ckeyLen = b[3];
    this.ekeyLen = b[4];
    this.ckeyPageSize = b.readUInt16BE(5) * 1024;
    this.ckeyPageCount = b.readUInt32BE(9);
    const especSize = b.readUInt32BE(18);
    this.pageIndexStart = 22 + especSize;
    this.ckeyPagesStart = this.pageIndexStart + this.ckeyPageCount * (this.ckeyLen + 16);
  }

  findEKeyForCKey(ckeyBuf) {
    const b = this.encBuf;
    const stride = this.ckeyLen + 16;
    let lo = 0, hi = this.ckeyPageCount - 1, page = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const off = this.pageIndexStart + mid * stride;
      const cmp = Buffer.compare(ckeyBuf, b.subarray(off, off + this.ckeyLen));
      if (cmp === 0) { page = mid; break; }
      if (cmp < 0) hi = mid - 1;
      else { page = mid; lo = mid + 1; }
    }
    if (page < 0) return null;
    let p = this.ckeyPagesStart + page * this.ckeyPageSize;
    const end = p + this.ckeyPageSize;
    while (p + 6 + this.ckeyLen + this.ekeyLen <= end) {
      const kCount = b[p];
      if (kCount === 0) break;
      const ckey = b.subarray(p + 6, p + 6 + this.ckeyLen);
      if (Buffer.compare(ckey, ckeyBuf) === 0) {
        return b.subarray(p + 6 + this.ckeyLen, p + 6 + this.ckeyLen + this.ekeyLen);
      }
      p += 6 + this.ckeyLen + kCount * this.ekeyLen;
    }
    return null;
  }

  _parseRoot(buf) {
    const map = new Map();
    if (buf.subarray(0, 4).toString('ascii') !== 'TSFM') {
      throw new Error(`Unsupported root magic: ${buf.subarray(0, 4).toString('ascii')}`);
    }
    const headerSize = buf.readUInt32LE(4);
    const version = buf.readUInt32LE(8);
    let pos = headerSize;
    // Locale preference: enUS (0x2) or All (0xFFFFFFFF)
    const EN_US = 0x2;
    const NO_NAME_HASH = 0x10000000;
    const blockHdr = version >= 2 ? 17 : 12;
    while (pos + blockHdr <= buf.length) {
      const numRecords = buf.readUInt32LE(pos);
      if (numRecords === 0 || numRecords > 1000000) break;
      const localeFlags = version >= 2 ? buf.readUInt32LE(pos + 4) : buf.readUInt32LE(pos + 8);
      const contentFlags = version >= 2 ? buf.readUInt32LE(pos + 12) : buf.readUInt32LE(pos + 4);
      const deltasOff = pos + blockHdr;
      const ckeysOff = deltasOff + numRecords * 4;
      const hasNames = !(contentFlags & NO_NAME_HASH);
      const nextPos = ckeysOff + numRecords * 16 + (hasNames ? numRecords * 8 : 0);
      if (nextPos > buf.length) break;

      const isEnUs = (localeFlags & EN_US) !== 0 || localeFlags === 0xffffffff;
      let fdid = 0;
      for (let i = 0; i < numRecords; i++) {
        const delta = buf.readInt32LE(deltasOff + i * 4);
        fdid = i === 0 ? delta : fdid + 1 + delta;
        if (isEnUs || !map.has(fdid)) {
          map.set(fdid, buf.subarray(ckeysOff + i * 16, ckeysOff + (i + 1) * 16));
        }
      }
      pos = nextPos;
    }
    return map;
  }

  hasFdid(fdid) {
    return this.fdidToCKey.has(fdid);
  }

  readByFdid(fdid) {
    const ckey = this.fdidToCKey.get(fdid);
    if (!ckey) return null;
    const ekey = this.findEKeyForCKey(ckey);
    if (!ekey) return null;
    return this.readByEKey(ekey);
  }

  close() {
    for (const fd of this.fds.values()) fs.closeSync(fd);
    this.fds.clear();
  }
}
