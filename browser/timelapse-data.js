import {regionOffset} from './worldmap.js';

export const TRACK_INFO = Object.freeze({
  0: {name: 'Flight Path', color: [1.0, 0.72, 0.16, 1.0], hex: '#ffb829', altitude: 95},
  1: {name: 'Ghost', color: [0.62, 0.88, 1.0, 0.85], hex: '#9ee0ff', altitude: 3.5},
  2: {name: 'Mounted', color: [0.20, 0.92, 0.62, 1.0], hex: '#33eb9e', altitude: 3.2},
  3: {name: 'On Foot', color: [0.92, 0.95, 1.0, 0.95], hex: '#ebf2ff', altitude: 2.5},
  4: {name: 'Swimming', color: [0.16, 0.58, 1.0, 0.95], hex: '#2994ff', altitude: 1.5},
  5: {name: 'Bear Form', color: [0.85, 0.45, 0.25, 1.0], hex: '#d97340', altitude: 3.0},
  6: {name: 'Cat Form', color: [1.0, 0.55, 0.20, 1.0], hex: '#ff8c33', altitude: 2.8},
  7: {name: 'Aquatic Form', color: [0.20, 0.75, 0.95, 1.0], hex: '#33bff2', altitude: 1.5},
  8: {name: 'Travel Form', color: [0.45, 0.95, 0.45, 1.0], hex: '#73f273', altitude: 3.2},
  9: {name: 'Moonkin Form', color: [0.75, 0.65, 1.0, 1.0], hex: '#bfa6ff', altitude: 3.0},
  10: {name: 'Ghost Wolf', color: [0.55, 0.85, 1.0, 1.0], hex: '#8cd9ff', altitude: 3.2},
  11: {name: 'Stealthed', color: [0.65, 0.55, 0.85, 0.8], hex: '#a68cd9', altitude: 2.5},
});

export const INSTANCE_NAMES = Object.freeze({
  0: 'Eastern Kingdoms',
  1: 'Kalimdor',
  369: 'Deeprun Tram',
  2991: 'Zephras Isle',
});

export const ZEPHRAS_ISLE = Object.freeze({
  inst: 2991,
  center: [-43373, 6500],
  bounds: [-44563, 4355, -42182, 8645], // [x0, z0, x1, z1]
  offset: [-42183, 8652],
});

export const RARITY_COLORS = Object.freeze({
  0: '#9d9d9d', // Poor
  1: '#ffffff', // Common
  2: '#1eff00', // Uncommon
  3: '#0070dd', // Rare
  4: '#a335ee', // Epic
  5: '#ff8000', // Legendary
});

export function fallbackIconForItem(itemType, itemSubType) {
  const t = String(itemType || '').toLowerCase();
  const s = String(itemSubType || '').toLowerCase();
  if (t === 'weapon') {
    if (s.includes('bow')) return 'INV_Weapon_Bow_07';
    if (s.includes('gun')) return 'INV_Weapon_Rifle_01';
    if (s.includes('staff') || s.includes('staves')) return 'INV_Staff_08';
    if (s.includes('dagger')) return 'INV_Weapon_ShortBlade_05';
    if (s.includes('mace')) return 'INV_Mace_04';
    if (s.includes('axe')) return 'INV_Axe_04';
    if (s.includes('wand')) return 'INV_Wand_01';
    return 'INV_Sword_04';
  }
  if (t === 'armor') {
    if (s.includes('shield')) return 'INV_Shield_04';
    if (s.includes('cloth')) return 'INV_Chest_Cloth_01';
    if (s.includes('leather')) return 'INV_Chest_Leather_01';
    if (s.includes('mail')) return 'INV_Chest_Chain';
    if (s.includes('plate')) return 'INV_Chest_Plate01';
    return 'INV_Shirt_01';
  }
  if (t === 'consumable') return 'INV_Potion_54';
  if (t === 'container') return 'INV_Misc_Bag_08';
  if (t === 'quest') return 'INV_Misc_Note_01';
  if (t === 'trade goods') return 'INV_Misc_Herb_01';
  if (t === 'recipe') return 'INV_Scroll_03';
  return 'INV_Misc_Coin_01';
}

/** Fallback region offsets matching Azeroth Racer's standard layout when no manifest is supplied. */
export const DEFAULT_OFFSETS = Object.freeze({
  0: [17792, 1066.6666666666642],
  1: [-4800, 4800],
  2991: ZEPHRAS_ISLE.offset,
});

export function regionOffsetsForManifest(manifest) {
  const offsets = {...DEFAULT_OFFSETS};
  if (!manifest?.regions) return offsets;
  const ek = manifest.regions.find(r => r.map === 'Azeroth');
  const kal = manifest.regions.find(r => r.map === 'Kalimdor');
  if (ek) offsets[0] = regionOffset(ek);
  if (kal) offsets[1] = regionOffset(kal);
  return offsets;
}

export function wowToRender(inst, wowX, wowY, offsets = DEFAULT_OFFSETS) {
  const k = offsets[inst];
  if (!k || !Number.isFinite(wowX) || !Number.isFinite(wowY)) return null;
  return [k[0] - wowY, k[1] - wowX];
}

export function trackInfo(track) {
  return TRACK_INFO[track] ?? TRACK_INFO[3];
}

export function instanceName(inst) {
  return INSTANCE_NAMES[inst] ?? `Instance ${inst}`;
}

/**
 * Parses an exported AutoBiographer timelapse JSON into compact, binary-searchable
 * typed arrays and segment/milestone metadata for GPU upload and O(log N) scrubbing.
 */
export function parseTimelapse(json, manifest) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.segments)) {
    throw new Error('Invalid timelapse JSON: missing segments array');
  }
  const offsets = regionOffsetsForManifest(manifest);
  const meta = json.meta ?? {};
  const rawSegments = json.segments;
  const rawLevels = Array.isArray(json.levels) ? json.levels : [];
  const rawMilestones = Array.isArray(json.milestones) ? json.milestones : [];
  const rawGear = Array.isArray(json.gearChanges) ? json.gearChanges : [];

  // First pass: count total points across all segments.
  let totalPoints = 0;
  for (const s of rawSegments) {
    if (Array.isArray(s.pts)) totalPoints += s.pts.length;
  }

  const px = new Float32Array(totalPoints);
  const pz = new Float32Array(totalPoints);
  const pActive = new Float32Array(totalPoints);
  const pReal = new Float64Array(totalPoints);
  const pDist = new Float32Array(totalPoints);
  const pTrack = new Uint8Array(totalPoints);
  const pInst = new Uint16Array(totalPoints);
  const pLvl = new Uint8Array(totalPoints);
  const pFlags = new Uint8Array(totalPoints); // bit 0: onContinent, bit 1: breakBefore (new/discontinuous segment)

  const segments = [];
  let cursor = 0;
  let activeCursor = 0;
  let cumDist = 0;
  let lastValidInst = -1;
  let lastValidX = 0;
  let lastValidZ = 0;
  let hasLastValid = false;

  for (let si = 0; si < rawSegments.length; si++) {
    const s = rawSegments[si];
    const pts = s.pts;
    if (!Array.isArray(pts) || pts.length === 0) continue;

    const inst = s.inst ?? 0;
    const track = s.track ?? 3;
    const lvl = Math.max(1, Math.min(255, s.lvl ?? 1));
    const t0 = s.t0 ?? 0;
    const t1 = s.t1 ?? t0;
    const onContinent = inst === 0 || inst === 1 || inst === 2991;
    const segDur = Math.max(0.5, t1 - t0);

    // Compress offline/idle gaps between segments; keep a brief beat on continent switches.
    if (segments.length > 0) {
      const prev = segments[segments.length - 1];
      if (prev.inst !== inst) activeCursor += 0.5;
    }

    const startPt = cursor;
    const activeT0 = activeCursor;
    let prevPtX = 0;
    let prevPtZ = 0;
    let prevDt = 0;

    for (let pi = 0; pi < pts.length; pi++) {
      const pt = pts[pi];
      const dt = Math.max(0, Number(pt[0]) || 0);
      const wowX = Number(pt[1]) || 0;
      const wowY = Number(pt[2]) || 0;
      const rendered = onContinent ? wowToRender(inst, wowX, wowY, offsets) : null;
      const rx = rendered ? rendered[0] : (hasLastValid ? lastValidX : 0);
      const rz = rendered ? rendered[1] : (hasLastValid ? lastValidZ : 0);

      if (onContinent && rendered) {
        if (pi > 0) {
          const stepDist = Math.hypot(rx - prevPtX, rz - prevPtZ);
          if (stepDist < 5000) cumDist += stepDist;
        }
        prevPtX = rx;
        prevPtZ = rz;
        lastValidX = rx;
        lastValidZ = rz;
        lastValidInst = inst;
        hasLastValid = true;
      }

      const activeT = activeT0 + (pts.length === 1 ? 0 : Math.min(segDur, dt));
      px[cursor] = rx;
      pz[cursor] = rz;
      pActive[cursor] = activeT;
      pReal[cursor] = t0 + dt;
      pDist[cursor] = cumDist;
      pTrack[cursor] = track;
      pInst[cursor] = inst;
      pLvl[cursor] = lvl;

      const isBreak = pi === 0 && (!s.cont || inst !== lastValidInst || segments.length === 0);
      pFlags[cursor] = (onContinent ? 1 : 0) | (isBreak ? 2 : 0);
      prevDt = dt;
      cursor++;
    }

    const activeT1 = Math.max(activeT0 + 0.5, activeT0 + Math.max(segDur, prevDt));
    activeCursor = activeT1;

    segments.push({
      index: si,
      startPt,
      endPt: cursor,
      activeT0,
      activeT1,
      t0,
      t1,
      inst,
      track,
      lvl,
      cont: !!s.cont,
      onContinent,
    });
  }

  const totalActive = activeCursor;

  // Map a real timestamp `t` to activeTime via binary search on segments.
  const realToActive = t => {
    if (!segments.length) return 0;
    if (t <= segments[0].t0) return segments[0].activeT0;
    const last = segments[segments.length - 1];
    if (t >= last.t1) return last.activeT1;
    let lo = 0, hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].t0 <= t) lo = mid;
      else hi = mid - 1;
    }
    const seg = segments[lo];
    if (t >= seg.t1) return seg.activeT1;
    const span = Math.max(1e-6, seg.t1 - seg.t0);
    const f = Math.max(0, Math.min(1, (t - seg.t0) / span));
    return seg.activeT0 + f * (seg.activeT1 - seg.activeT0);
  };

  const levels = rawLevels.map(l => ({
    lvl: l.lvl,
    t: l.t,
    activeTime: realToActive(l.t),
    played: l.played ?? 0,
    money: l.money ?? 0,
  }));

  const milestones = rawMilestones.map((m, idx) => {
    const inst = m.inst ?? 0;
    const onContinent = inst === 0 || inst === 1 || inst === 2991;
    const rendered = onContinent ? wowToRender(inst, m.wowX, m.wowY, offsets) : null;
    return {
      index: idx,
      t: m.t,
      activeTime: realToActive(m.t),
      type: m.type,
      inst,
      onContinent: !!rendered,
      x: rendered ? rendered[0] : 0,
      z: rendered ? rendered[1] : 0,
      label: m.label ?? m.type,
      lvl: m.lvl,
      xp: m.xp,
      zone: m.zone,
      itemId: m.itemId,
      rarity: m.rarity,
      ilvl: m.ilvl,
      itemType: m.itemType,
      itemSubType: m.itemSubType,
      img: m.img,
    };
  });

  const gearChanges = rawGear.map(g => ({
    t: g.t,
    activeTime: realToActive(g.t),
    slot: g.slot,
    itemId: g.itemId ?? 0,
  }));

  return {
    meta,
    offsets,
    pointCount: cursor,
    totalActive,
    totalDistance: cumDist,
    segments,
    levels,
    milestones,
    gearChanges,
    px,
    pz,
    pActive,
    pReal,
    pDist,
    pTrack,
    pInst,
    pLvl,
    pFlags,
  };
}

/**
 * Samples the timelapse state at `activeTime` in O(log N).
 */
export function sampleTimelapse(data, activeTime) {
  const n = data.pointCount;
  if (!n) {
    return {
      activeTime: 0, progress: 0, realTime: 0, level: 1, played: 0, money: 0,
      distanceYd: 0, track: 3, inst: 0, onContinent: false,
      x: 0, z: 0, yaw: 0, headIndex: 0,
    };
  }
  const t = Math.max(0, Math.min(data.totalActive, activeTime));
  const {pActive, px, pz, pReal, pDist, pTrack, pInst, pLvl, pFlags, levels} = data;

  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pActive[mid] <= t) lo = mid;
    else hi = mid - 1;
  }

  const next = Math.min(n - 1, lo + 1);
  const t0 = pActive[lo], t1 = pActive[next];
  const canInterp = next > lo && (pFlags[next] & 1) !== 0 && (pFlags[lo] & 1) !== 0 && pInst[next] === pInst[lo] && t1 > t0;
  const f = canInterp ? Math.max(0, Math.min(1, (t - t0) / (t1 - t0))) : 0;

  const x = px[lo] + (px[next] - px[lo]) * f;
  const z = pz[lo] + (pz[next] - pz[lo]) * f;
  const realTime = pReal[lo] + (pReal[next] - pReal[lo]) * f;
  const distanceYd = pDist[lo] + (pDist[next] - pDist[lo]) * f;

  // Estimate heading from local tangent.
  const lookBack = Math.max(0, lo - 3);
  const dx = x - px[lookBack];
  const dz = z - pz[lookBack];
  const yaw = Math.hypot(dx, dz) > 0.5 ? Math.atan2(-dx, -dz) : 0;

  // Lookup played & money from latest level snapshot <= realTime.
  let level = pLvl[lo], played = 0, money = 0;
  if (levels.length) {
    let llo = 0, lhi = levels.length - 1;
    if (t >= levels[0].activeTime) {
      while (llo < lhi) {
        const mid = (llo + lhi + 1) >> 1;
        if (levels[mid].activeTime <= t) llo = mid;
        else lhi = mid - 1;
      }
      const snap = levels[llo];
      level = Math.max(level, snap.lvl);
      played = snap.played;
      money = snap.money;
    }
  }

  return {
    activeTime: t,
    progress: data.totalActive > 0 ? t / data.totalActive : 0,
    realTime,
    level,
    played,
    money,
    distanceYd,
    track: pTrack[lo],
    inst: pInst[lo],
    onContinent: (pFlags[lo] & 1) !== 0,
    x,
    z,
    yaw,
    headIndex: lo,
    interp: f,
  };
}

export function formatPlayed(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`;
}

export function formatMoney(copper) {
  const c = Math.max(0, Math.floor(copper));
  const g = Math.floor(c / 10000);
  const s = Math.floor((c % 10000) / 100);
  const rem = c % 100;
  return g > 0 ? `${g}g ${s}s` : s > 0 ? `${s}s ${rem}c` : `${rem}c`;
}

/**
 * Finds the first activeTime where the character actually moves on a continent
 * (skipping initial stationary addon-config pauses at spawn).
 */
export function firstMovementTime(data) {
  if (!data?.pointCount) return 0;
  const {pointCount, px, pz, pActive, pFlags, pInst} = data;
  for (let i = 1; i < pointCount; i++) {
    if ((pFlags[i] & 1) === 0 || (pFlags[i - 1] & 1) === 0) continue;
    if (pInst[i] !== pInst[i - 1]) continue;
    if (Math.hypot(px[i] - px[i - 1], pz[i] - pz[i - 1]) > 0.5) {
      return Math.max(0, pActive[i - 1]);
    }
  }
  return 0;
}

const ADT_SCALE = 1600 / 3;

/**
 * Computes the unique set of WoW ADT tiles (and an optional surrounding ring)
 * visited by the timelapse trail on Eastern Kingdoms (inst 0) and Kalimdor (inst 1),
 * prioritized in forward playback order starting from `fromTime`.
 */
export function computeTrailTiles(data, manifest, ring = 1, fromTime = 0) {
  const empty = {tiles: [], azeroth: 0, kalimdor: 0, total: 0};
  if (!data?.pointCount) return empty;
  const regions = manifest?.regions;
  const ekIdx = regions ? regions.findIndex(r => r.map === 'Azeroth') : 1;
  const kalIdx = regions ? regions.findIndex(r => r.map === 'Kalimdor') : 0;
  const regionForInst = inst => {
    if (inst === 0 && ekIdx >= 0) return {region: ekIdx, origin: regions?.[ekIdx]?.tile_origin ?? [0, 0], placement: regions?.[ekIdx]?.placement ?? [DEFAULT_OFFSETS[0][0] - 32 * ADT_SCALE, DEFAULT_OFFSETS[0][1] - 32 * ADT_SCALE]};
    if (inst === 1 && kalIdx >= 0) return {region: kalIdx, origin: regions?.[kalIdx]?.tile_origin ?? [0, 0], placement: regions?.[kalIdx]?.placement ?? [DEFAULT_OFFSETS[1][0] - 32 * ADT_SCALE, DEFAULT_OFFSETS[1][1] - 32 * ADT_SCALE]};
    return null;
  };

  const totalSpan = Math.max(1, data.totalActive || 1);
  const byKey = new Map();
  let azeroth = 0, kalimdor = 0;
  const r0 = regionForInst(0);
  const r1 = regionForInst(1);

  for (let i = 0; i < data.pointCount; i++) {
    if ((data.pFlags[i] & 1) === 0) continue;
    const inst = data.pInst[i];
    const info = inst === 0 ? r0 : inst === 1 ? r1 : null;
    if (!info) continue;
    const ptTime = data.pActive[i];
    const orderTime = ptTime >= fromTime ? ptTime - fromTime : (totalSpan - fromTime) + ptTime;
    const tx = Math.floor((data.px[i] - info.placement[0]) / ADT_SCALE) + info.origin[0];
    const ty = Math.floor((data.pz[i] - info.placement[1]) / ADT_SCALE) + info.origin[1];
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        const x = tx + dx, y = ty + dy;
        if (x < 0 || x >= 64 || y < 0 || y >= 64) continue;
        const k = `${info.region}:${x}:${y}`;
        const existing = byKey.get(k);
        if (!existing) {
          byKey.set(k, {region: info.region, inst, x, y, orderTime});
          if (inst === 0) azeroth++;
          else kalimdor++;
        } else if (orderTime < existing.orderTime) {
          existing.orderTime = orderTime;
        }
      }
    }
  }
  const tiles = Array.from(byKey.values()).sort((a, b) => a.orderTime - b.orderTime);
  return {tiles, azeroth, kalimdor, total: tiles.length};
}
