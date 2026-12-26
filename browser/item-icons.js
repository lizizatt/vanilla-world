import {fallbackIconForItem} from './timelapse-data.js';

function parseDbc(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 20 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'WDBC') {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, true);
  const fields = view.getUint32(8, true);
  const stride = view.getUint32(12, true);
  const strings = view.getUint32(16, true);
  const base = 20 + count * stride;
  if (!count || stride !== fields * 4 || base + strings !== bytes.length) return null;
  const decoder = new TextDecoder();
  const str = off => {
    if (off >= strings) return '';
    const end = bytes.indexOf(0, base + off);
    return end >= 0 ? decoder.decode(bytes.subarray(base + off, end)) : '';
  };
  return {view, count, fields, stride, str};
}

export class ItemIconService {
  constructor(source, emit, wasm) {
    this.source = source;
    this.emit = emit;
    this.wasm = wasm;
    this.dbcsLoaded = false;
    this.itemToDisplay = new Map();
    this.displayToIcon = new Map();
    this.iconCache = new Map();
    this.pendingBlps = new Map();
  }

  async ensureDbcs(stopped) {
    if (this.dbcsLoaded) return;
    this.dbcsLoaded = true;
    const read = p => this.source.read(p, {background: true, shouldDefer: stopped});
    try {
      const disp = parseDbc(await read('DBFilesClient\\ItemDisplayInfo.dbc'));
      if (disp && disp.fields >= 6) {
        for (let i = 0; i < disp.count; i++) {
          const at = 20 + i * disp.stride;
          const id = disp.view.getUint32(at, true);
          const icon = disp.str(disp.view.getUint32(at + 20, true));
          if (icon) this.displayToIcon.set(id, icon);
        }
      }
    } catch { /* optional */ }
    try {
      const items = parseDbc(await read('DBFilesClient\\Item.dbc'));
      if (items && items.fields >= 6) {
        for (let i = 0; i < items.count; i++) {
          const at = 20 + i * items.stride;
          const id = items.view.getUint32(at, true);
          const dispId = items.view.getUint32(at + 20, true);
          if (dispId) this.itemToDisplay.set(id, dispId);
        }
      }
    } catch { /* optional: stock 1.12.1 has no Item.dbc */ }
  }

  resolveIconName(itemId, itemType, itemSubType) {
    const dispId = itemId ? this.itemToDisplay.get(itemId) : undefined;
    const dbcIcon = dispId ? this.displayToIcon.get(dispId) : undefined;
    return dbcIcon || fallbackIconForItem(itemType, itemSubType);
  }

  async decodeBlp(iconName, stopped) {
    const norm = iconName.toLowerCase();
    if (this.iconCache.has(norm)) return this.iconCache.get(norm);
    if (this.pendingBlps.has(norm)) return this.pendingBlps.get(norm);
    const p = (async () => {
      try {
        const bytes = await this.source.read(`Interface\\Icons\\${iconName}.blp`, {background: true, shouldDefer: stopped});
        const handle = new this.wasm.SceneTexture(bytes);
        try {
          const meta = JSON.parse(handle.metadata());
          const rgba = handle.rgba();
          const res = {width: meta.width, height: meta.height, rgba};
          this.iconCache.set(norm, res);
          return res;
        } finally {
          handle.free();
        }
      } catch {
        this.iconCache.set(norm, null);
        return null;
      } finally {
        this.pendingBlps.delete(norm);
      }
    })();
    this.pendingBlps.set(norm, p);
    return p;
  }

  async request(items, stopped = () => false) {
    if (!Array.isArray(items) || !items.length) return;
    await this.ensureDbcs(stopped);
    if (stopped()) return;
    const out = [];
    const transfers = [];
    for (const item of items) {
      if (stopped()) return;
      const iconName = this.resolveIconName(item.itemId, item.itemType, item.itemSubType);
      const decoded = await this.decodeBlp(iconName, stopped);
      if (decoded?.rgba) {
        const copy = new Uint8Array(decoded.rgba);
        out.push({key: item.key, width: decoded.width, height: decoded.height, rgba: copy});
        transfers.push(copy.buffer);
      }
    }
    if (out.length && !stopped()) {
      this.emit({event: 'item-icons', icons: out}, transfers);
    }
  }
}
