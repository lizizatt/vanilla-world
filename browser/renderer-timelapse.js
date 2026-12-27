import {DEPTH_STATE,depthAttachment} from './render-passes.js';
import {shaderSetFor,activeBody,activeFramedBody} from './body-shaders.js';
import {latLonOf} from './equirect.js';
import {HEIGHT_W,HEIGHT_H} from './height-bake.js';
import {trackInfo,ZEPHRAS_ISLE} from './timelapse-data.js';

const TRAIL_FLOATS = 8; // pos.xyz, activeTime, color.rgba
const MARKER_FLOATS = 8; // pos.xyz, activeTime, color.rgba (w = kind/scale)

const MILESTONE_COLORS = Object.freeze({
  LevelUp: [1.0, 0.84, 0.20, 1.0],
  BossKill: [1.0, 0.22, 0.25, 0.95],
  PlayerDeath: [0.65, 0.85, 1.0, 0.85],
  ZoneFirstVisit: [0.35, 0.95, 0.55, 0.75],
  FirstEquippedItem: [0.65, 0.45, 1.0, 0.75],
  FirstAcquiredItem: [0.25, 0.85, 0.45, 0.55],
});

const ISLAND_RX = 1750, ISLAND_RZ = 2450;
const ADT_SCALE = 1600 / 3;
let loadedZephras = null;

export function zephrasIslandHeight(x, z) {
  if (loadedZephras) {
    const {tx0, tx1, ty0, ty1, gridW, gridH, heights} = loadedZephras;
    const [kx, kz] = ZEPHRAS_ISLE.offset;
    const wowY = kx - x;
    const wowX = kz - z;
    const gx = (32 - wowY / ADT_SCALE - tx0) * (gridW / (tx1 - tx0 + 1));
    const gy = (32 - wowX / ADT_SCALE - ty0) * (gridH / (ty1 - ty0 + 1));
    if (gx >= 0 && gx < gridW - 1 && gy >= 0 && gy < gridH - 1) {
      const ix = Math.floor(gx), iy = Math.floor(gy);
      const fx = gx - ix, fy = gy - iy;
      const clampH = v => (v < -20 ? -20 : v);
      const h00 = clampH(heights[iy * gridW + ix]);
      const h10 = clampH(heights[iy * gridW + ix + 1]);
      const h01 = clampH(heights[(iy + 1) * gridW + ix]);
      const h11 = clampH(heights[(iy + 1) * gridW + ix + 1]);
      const h = (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
      return Math.max(0, h);
    }
    return 0;
  }
  const [cx, cz] = ZEPHRAS_ISLE.center;
  const r = Math.hypot((x - cx) / ISLAND_RX, (z - cz) / ISLAND_RZ);
  if (r >= 1.0) return 0;
  return Math.max(2, 42 * (1 - r * r));
}

export function sampleBilinearGrid(heightGrid, x, z, body) {
  if (!heightGrid?.length) return 0;
  const {lat, lon} = latLonOf(x, z, body.centre, body.radius);
  const u = (lon / (2 * Math.PI) + 0.5) * HEIGHT_W - 0.5;
  const v = (0.5 - lat / Math.PI) * HEIGHT_H - 0.5;
  const x0 = ((Math.floor(u) % HEIGHT_W) + HEIGHT_W) % HEIGHT_W;
  const x1 = (x0 + 1) % HEIGHT_W;
  const y0 = Math.max(0, Math.min(HEIGHT_H - 1, Math.floor(v)));
  const y1 = Math.max(0, Math.min(HEIGHT_H - 1, y0 + 1));
  const fx = u - Math.floor(u);
  const fy = Math.max(0, Math.min(1, v - Math.floor(v)));
  const valid = val => (Number.isFinite(val) && val > -300 ? Math.max(0, val) : null);
  const h00 = valid(heightGrid[y0 * HEIGHT_W + x0]);
  const h10 = valid(heightGrid[y0 * HEIGHT_W + x1]);
  const h01 = valid(heightGrid[y1 * HEIGHT_W + x0]);
  const h11 = valid(heightGrid[y1 * HEIGHT_W + x1]);
  const vals = [
    [h00, (1 - fx) * (1 - fy)],
    [h10, fx * (1 - fy)],
    [h01, (1 - fx) * fy],
    [h11, fx * fy],
  ];
  let sum = 0, wsum = 0;
  for (const [val, w] of vals) {
    if (val !== null) { sum += val * w; wsum += w; }
  }
  return wsum > 0 ? sum / wsum : 0;
}

export function sampleGround(heightGrid, x, z, body, cameraFloor) {
  const zh = zephrasIslandHeight(x, z);
  if (zh > 0) return {y: zh, exact: true};
  const baseY = sampleBilinearGrid(heightGrid, x, z, body);
  // Ironforge inner cavern: avoid climbing over the >560 yd mountain peak above the Great Forge/Commons.
  if (baseY > 560 && Math.hypot(x - 19110, z - 5906) <= 350) {
    if (cameraFloor) {
      const interiorY = cameraFloor(x, 360, z);
      if (Number.isFinite(interiorY) && interiorY > 400 && interiorY < 560) {
        return {y: interiorY, exact: true};
      }
    }
    return {y: 512, exact: false};
  }
  if (cameraFloor) {
    const adtY = cameraFloor(x, baseY - 100, z);
    if (Number.isFinite(adtY) && adtY > baseY - 100 && (adtY > 0.5 || baseY <= 1.0)) {
      return {y: adtY, exact: true};
    }
  }
  return {y: baseY, exact: false};
}

export function sampleHeightAt(heightGrid, x, z, body, cameraFloor) {
  return sampleGround(heightGrid, x, z, body, cameraFloor).y;
}

export function trailAltitude(track, exact = false) {
  const alt = trackInfo(track).altitude;
  if (track === 0 || !exact) return alt;
  return Math.min(alt, 1.5);
}

export function timelapseShaderFor(body) {
  const bendShader = shaderSetFor(body).bend;
  return `
struct U {
  eye: vec4f,
  right: vec4f,
  up: vec4f,
  forward: vec4f,
  params: vec4f,   // x: aspect, y: near, z: far, w: currentTime
  bend: vec4f,     // x: bendK, y: eyeZ, z: trailWidthPx, w: viewportH
  head: vec4f,     // xyz: headPos, w: headActive (1 or 0)
  headColor: vec4f,// rgba
  cutoffs: vec4f   // x: trailMinTime, y: markerMinTime
};
struct Pt {
  pos: vec3f,
  t: f32,
  color: vec4f,
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> pts: array<Pt>;

fn bendEye() -> vec3f { return vec3f(u.eye.x, u.eye.y, u.bend.y); }
${bendShader}

fn project(worldPos: vec3f) -> vec4f {
  let rel = bend(worldPos - u.eye.xyz, bendEye(), u.bend.x);
  let z = dot(rel, u.forward.xyz);
  let near = u.params.y;
  let far = u.params.z;
  return vec4f(
    dot(rel, u.right.xyz) / (0.55 * u.params.x),
    dot(rel, u.up.xyz) / 0.55,
    (z - near) * far / (far - near),
    z
  );
}

struct V {
  @builtin(position) clip: vec4f,
  @location(0) color: vec4f,
  @location(1) edge: f32,
};

@vertex fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> V {
  var out: V;
  out.clip = vec4f(0.0, 0.0, 2.0, 1.0);
  out.color = vec4f(0.0);
  out.edge = 0.0;

  let a = pts[iid];
  let b = pts[iid + 1u];
  let cur = u.params.w;
  if (a.color.a == 0.0 || b.color.a <= 0.0 || a.t > cur || b.t < u.cutoffs.x) {
    return out;
  }

  // Smoothly interpolate leading segment endpoint.
  var p0 = a.pos;
  var p1 = b.pos;
  let ca = vec4f(a.color.rgb, abs(a.color.a));
  var c1 = b.color;
  if (b.t > cur) {
    let span = max(1e-5, b.t - a.t);
    let f = clamp((cur - a.t) / span, 0.0, 1.0);
    p1 = mix(a.pos, b.pos, f);
    c1 = mix(ca, b.color, f);
  }

  let clip0 = project(p0);
  let clip1 = project(p1);
  let near = u.params.y;
  if (clip0.w <= near || clip1.w <= near) {
    return out;
  }

  let ndc0 = clip0.xy / clip0.w;
  let ndc1 = clip1.xy / clip1.w;
  let aspect = u.params.x;
  let delta = vec2f((ndc1.x - ndc0.x) * aspect, ndc1.y - ndc0.y);
  let len = length(delta);
  let dir = select(vec2f(1.0, 0.0), delta / len, len > 1e-6);
  let perp = vec2f(-dir.y, dir.x);

  // Quad corners: 0=(0,-1), 1=(1,-1), 2=(0,+1), 3=(0,+1), 4=(1,-1), 5=(1,+1)
  let endBit = (vid == 1u || vid == 4u || vid == 5u);
  let side = select(-1.0, 1.0, vid == 2u || vid == 3u || vid == 5u);

  let baseClip = select(clip0, clip1, endBit);
  let pxHalf = u.bend.z / max(1.0, u.bend.w);
  let offsetNdc = vec2f(perp.x / aspect, perp.y) * (side * pxHalf);

  out.clip = vec4f(baseClip.xy + offsetNdc * baseClip.w, baseClip.zw);
  // Subtle age fade while keeping recent trail bright.
  let age = max(0.0, cur - select(a.t, min(b.t, cur), endBit));
  let recency = 0.55 + 0.45 * exp(-age * 0.00015);
  let col = select(ca, c1, endBit);
  out.color = vec4f(col.rgb * (0.85 + 0.35 * recency), col.a * recency);
  out.edge = side;
  return out;
}

@fragment fn fs(v: V) -> @location(0) vec4f {
  let alpha = v.color.a * (1.0 - smoothstep(0.45, 1.0, abs(v.edge)));
  if (alpha <= 0.01) { discard; }
  return vec4f(v.color.rgb * alpha, alpha);
}
`;
}

export function markerShaderFor(body) {
  const bendShader = shaderSetFor(body).bend;
  return `
struct U {
  eye: vec4f,
  right: vec4f,
  up: vec4f,
  forward: vec4f,
  params: vec4f,
  bend: vec4f,
  head: vec4f,
  headColor: vec4f,
  cutoffs: vec4f
};
struct Marker {
  pos: vec3f,
  t: f32,
  color: vec4f,
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> markers: array<Marker>;

fn bendEye() -> vec3f { return vec3f(u.eye.x, u.eye.y, u.bend.y); }
${bendShader}

fn project(worldPos: vec3f) -> vec4f {
  let rel = bend(worldPos - u.eye.xyz, bendEye(), u.bend.x);
  let z = dot(rel, u.forward.xyz);
  let near = u.params.y;
  let far = u.params.z;
  return vec4f(
    dot(rel, u.right.xyz) / (0.55 * u.params.x),
    dot(rel, u.up.xyz) / 0.55,
    (z - near) * far / (far - near),
    z
  );
}

struct V {
  @builtin(position) clip: vec4f,
  @location(0) color: vec4f,
  @location(1) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> V {
  var out: V;
  out.clip = vec4f(0.0, 0.0, 2.0, 1.0);
  out.color = vec4f(0.0);
  out.uv = vec2f(0.0);

  let m = markers[iid];
  let cur = u.params.w;
  if (m.t > cur || m.t < u.cutoffs.y || m.color.a <= 0.0) { return out; }

  let age = cur - m.t;
  let burst = 1.0 + 1.4 * exp(-age * 0.4);
  let dist = max(50.0, length(m.pos - u.eye.xyz));
  let pillarH = clamp(dist * 0.06, 35.0, 1200.0) * burst;
  let halfW = clamp(dist * 0.007, 4.0, 140.0);

  let topBit = (vid == 2u || vid == 3u || vid == 5u);
  let side = select(-1.0, 1.0, vid == 1u || vid == 4u || vid == 5u);

  let worldPos = m.pos + u.right.xyz * (side * halfW) + vec3f(0.0, select(0.0, pillarH, topBit), 0.0);
  let clip = project(worldPos);
  if (clip.w <= u.params.y) { return out; }

  out.clip = clip;
  out.color = m.color;
  out.uv = vec2f(side, select(0.0, 1.0, topBit));
  return out;
}

@fragment fn fs(v: V) -> @location(0) vec4f {
  let radial = 1.0 - smoothstep(0.0, 1.0, abs(v.uv.x));
  let vertical = 1.0 - smoothstep(0.15, 1.0, v.uv.y);
  let alpha = v.color.a * radial * vertical;
  if (alpha <= 0.01) { discard; }
  return vec4f(v.color.rgb * alpha, alpha);
}
`;
}

export function levelUpShaderFor(body) {
  const bendShader = shaderSetFor(body).bend;
  return `
struct U {
  eye: vec4f,
  right: vec4f,
  up: vec4f,
  forward: vec4f,
  params: vec4f,
  bend: vec4f,
  head: vec4f,      // xyz: worldPos, w: progress (0..1)
  headColor: vec4f,
  cutoffs: vec4f
};
@group(0) @binding(0) var<uniform> u: U;

fn bendEye() -> vec3f { return vec3f(u.eye.x, u.eye.y, u.bend.y); }
${bendShader}

fn project(worldPos: vec3f) -> vec4f {
  let rel = bend(worldPos - u.eye.xyz, bendEye(), u.bend.x);
  let z = dot(rel, u.forward.xyz);
  let near = u.params.y;
  let far = u.params.z;
  return vec4f(
    dot(rel, u.right.xyz) / (0.55 * u.params.x),
    dot(rel, u.up.xyz) / 0.55,
    (z - near) * far / (far - near),
    z
  );
}

struct V {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) kind: f32, // 0=beam, 1=aura, 2=ground, 3=sparkle
  @location(2) @interpolate(flat) alpha: f32,
};

@vertex fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> V {
  var out: V;
  out.clip = vec4f(0.0, 0.0, 2.0, 1.0);
  out.uv = vec2f(0.0);
  out.kind = 0.0;
  out.alpha = 0.0;

  let p = u.head.w;
  if (p <= 0.0 || p >= 1.0) { return out; }

  let basePos = u.head.xyz;
  let dist = max(20.0, length(basePos - u.eye.xyz));
  let s = clamp(dist * 0.08, 6.0, 2600.0);
  let env = smoothstep(0.0, 0.12, p) * (1.0 - smoothstep(0.35, 1.0, p));

  let topBit = (vid == 2u || vid == 3u || vid == 5u);
  let side = select(-1.0, 1.0, vid == 1u || vid == 4u || vid == 5u);
  let vCoord = select(0.0, 1.0, topBit);

  var worldPos = basePos;
  if (iid == 0u) {
    // Tall intense white-gold central beam
    let halfW = s * 0.42 * (1.0 + 0.3 * sin(p * 12.0));
    let h = s * 4.5 * smoothstep(0.0, 0.18, p);
    worldPos = basePos + u.right.xyz * (side * halfW) + vec3f(0.0, vCoord * h - s * 0.1, 0.0);
    out.kind = 0.0;
    out.alpha = env * 1.15;
    out.uv = vec2f(side, vCoord);
  } else if (iid == 1u) {
    // Golden streaked vertical aura cylinder around base
    let halfW = s * 0.85 * (0.85 + 0.35 * p);
    let h = s * 1.9;
    worldPos = basePos + u.right.xyz * (side * halfW) + vec3f(0.0, vCoord * h - s * 0.05, 0.0);
    out.kind = 1.0;
    out.alpha = env * 0.85;
    out.uv = vec2f(side, vCoord);
  } else if (iid == 2u) {
    // Warm golden ground glow at base
    let r = s * 1.35 * (0.7 + 0.6 * p);
    worldPos = basePos + vec3f(side * r, s * 0.03, select(-1.0, 1.0, topBit) * r);
    out.kind = 2.0;
    out.alpha = env * 0.9;
    out.uv = vec2f(side, select(-1.0, 1.0, topBit));
  } else {
    // 12 radiating golden starburst sparkles
    let k = f32(iid - 3u);
    let ang = k * 2.399963 + p * 0.7;
    let rad = s * (0.28 + 0.75 * fract(k * 0.618)) * (0.35 + 1.1 * p);
    let lift = s * (0.2 + 2.4 * p * (0.6 + 0.4 * fract(k * 0.37)));
    let center = basePos + vec3f(cos(ang) * rad, lift, sin(ang) * rad);
    let twinkle = 0.55 + 0.45 * sin(p * 24.0 + k * 1.7);
    let sz = s * (0.18 + 0.12 * fract(k * 0.53)) * twinkle;
    let vCentered = select(-1.0, 1.0, topBit);
    worldPos = center + u.right.xyz * (side * sz) + u.up.xyz * (vCentered * sz);
    out.kind = 3.0;
    out.alpha = env * twinkle;
    out.uv = vec2f(side, vCentered);
  }

  let clip = project(worldPos);
  if (clip.w <= u.params.y) { return out; }
  out.clip = clip;
  return out;
}

@fragment fn fs(v: V) -> @location(0) vec4f {
  if (v.alpha <= 0.005) { discard; }
  if (v.kind < 0.5) {
    // Central white-gold beam
    let x = v.uv.x;
    let y = v.uv.y;
    let core = exp(-x * x * 18.0);
    let halo = exp(-x * x * 3.2);
    let vFade = smoothstep(0.0, 0.08, y) * (1.0 - smoothstep(0.25, 1.0, y));
    let col = vec3f(1.0, 0.98, 0.88) * core + vec3f(1.0, 0.72, 0.18) * halo * 0.85;
    let a = v.alpha * vFade * (core * 0.9 + halo * 0.55);
    return vec4f(col * a, a);
  } else if (v.kind < 1.5) {
    // Streaked vertical aura
    let x = v.uv.x;
    let y = v.uv.y;
    let edge = 1.0 - smoothstep(0.3, 1.0, abs(x));
    let streaks = 0.45 + 0.55 * pow(0.5 + 0.5 * sin(x * 22.0 + y * 3.0 - u.head.w * 14.0), 2.0);
    let vFade = smoothstep(0.0, 0.12, y) * (1.0 - smoothstep(0.35, 1.0, y));
    let a = v.alpha * edge * streaks * vFade;
    return vec4f(vec3f(1.0, 0.78, 0.24) * a, a);
  } else if (v.kind < 2.5) {
    // Ground glow disc
    let r = length(v.uv);
    if (r > 1.0) { discard; }
    let g = exp(-r * r * 3.5);
    let a = v.alpha * g;
    return vec4f(vec3f(1.0, 0.78, 0.22) * a, a);
  } else {
    // 4-point starburst sparkle + soft golden halo
    let x = abs(v.uv.x);
    let y = abs(v.uv.y);
    let r = length(v.uv);
    if (r > 1.0) { discard; }
    let star = exp(-min(x, y) * 14.0) * (1.0 - smoothstep(0.15, 0.95, max(x, y)));
    let halo = exp(-r * r * 4.5);
    let col = vec3f(1.0, 0.97, 0.85) * star + vec3f(1.0, 0.75, 0.20) * halo * 0.7;
    let a = v.alpha * (star * 0.95 + halo * 0.65);
    return vec4f(col * a, a);
  }
}
`;
}

export function photoShaderFor(body) {
  const bendShader = shaderSetFor(body).bend;
  return `
struct U {
  eye: vec4f,
  right: vec4f,
  up: vec4f,
  forward: vec4f,
  params: vec4f,
  bend: vec4f,
  head: vec4f,
  headColor: vec4f,
  cutoffs: vec4f
};
struct Photo {
  pos: vec3f,
  t: f32,
  uvRect: vec4f, // u0, v0, du, dv
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> photos: array<Photo>;
@group(0) @binding(2) var atlas: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

fn bendEye() -> vec3f { return vec3f(u.eye.x, u.eye.y, u.bend.y); }
${bendShader}

fn project(worldPos: vec3f) -> vec4f {
  let rel = bend(worldPos - u.eye.xyz, bendEye(), u.bend.x);
  let z = dot(rel, u.forward.xyz);
  let near = u.params.y;
  let far = u.params.z;
  return vec4f(
    dot(rel, u.right.xyz) / (0.55 * u.params.x),
    dot(rel, u.up.xyz) / 0.55,
    (z - near) * far / (far - near),
    z
  );
}

struct V {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) uvRect: vec4f,
};

@vertex fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> V {
  var out: V;
  out.clip = vec4f(0.0, 0.0, 2.0, 1.0);
  out.uv = vec2f(0.0);
  out.uvRect = vec4f(0.0);

  let ph = photos[iid];
  let cur = u.params.w;
  if (ph.t > cur || ph.t < u.cutoffs.y) { return out; }

  let dist = max(35.0, length(ph.pos - u.eye.xyz));
  let halfW = clamp(dist * 0.022, 9.0, 380.0);
  let height = halfW * 1.15;

  let topBit = (vid == 2u || vid == 3u || vid == 5u);
  let side = select(-1.0, 1.0, vid == 1u || vid == 4u || vid == 5u);
  // North-relative, tilted 45 degrees up from terrain facing south (+z) and upward (+y)
  let upTilt = vec3f(0.0, 0.70710678, -0.70710678);
  let worldPos = ph.pos + vec3f(side * halfW, 0.0, 0.0) + upTilt * select(0.0, height, topBit);
  let clip = project(worldPos);
  if (clip.w <= u.params.y) { return out; }

  out.clip = clip;
  out.uv = vec2f(side * 0.5 + 0.5, select(1.0, 0.0, topBit));
  out.uvRect = ph.uvRect;
  return out;
}

@fragment fn fs(v: V) -> @location(0) vec4f {
  let bx = 0.07;
  let by = 0.10;
  let puv = clamp(vec2f((v.uv.x - bx) / (1.0 - 2.0 * bx), (v.uv.y - by) / (1.0 - 2.0 * by)), vec2f(0.0), vec2f(1.0));
  let atlasUv = v.uvRect.xy + puv * v.uvRect.zw;
  let col = textureSample(atlas, samp, atlasUv);
  let inPhoto = v.uv.x >= bx && v.uv.x <= (1.0 - bx) && v.uv.y >= by && v.uv.y <= (1.0 - by);
  if (!inPhoto) {
    // Warm golden/wood WoW picture frame border
    let edge = min(min(v.uv.x, 1.0 - v.uv.x) / bx, min(v.uv.y, 1.0 - v.uv.y) / by);
    let innerTrim = edge > 0.72;
    let wood = vec3f(0.38, 0.25, 0.13) * (0.8 + 0.2 * edge);
    let gold = vec3f(0.96, 0.78, 0.34);
    return vec4f(select(wood, gold, innerTrim), 0.98);
  }
  // Self-illuminated crisp photo face with subtle ambient/gamma lift so dark scenes stay readable
  let lifted = clamp(pow(max(col.rgb, vec3f(0.0)), vec3f(0.82)) * 1.18 + vec3f(0.03), vec3f(0.0), vec3f(1.0));
  return vec4f(lifted, 1.0);
}
`;
}

export function gravestoneShaderFor(body) {
  const bendShader = shaderSetFor(body).bend;
  return `
struct U {
  eye: vec4f,
  right: vec4f,
  up: vec4f,
  forward: vec4f,
  params: vec4f,
  bend: vec4f,
  head: vec4f,
  headColor: vec4f,
  cutoffs: vec4f
};
struct Marker {
  pos: vec3f,
  t: f32,
  color: vec4f,
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> graves: array<Marker>;

fn bendEye() -> vec3f { return vec3f(u.eye.x, u.eye.y, u.bend.y); }
${bendShader}

fn project(worldPos: vec3f) -> vec4f {
  let rel = bend(worldPos - u.eye.xyz, bendEye(), u.bend.x);
  let z = dot(rel, u.forward.xyz);
  let near = u.params.y;
  let far = u.params.z;
  return vec4f(
    dot(rel, u.right.xyz) / (0.55 * u.params.x),
    dot(rel, u.up.xyz) / 0.55,
    (z - near) * far / (far - near),
    z
  );
}

struct V {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> V {
  var out: V;
  out.clip = vec4f(0.0, 0.0, 2.0, 1.0);
  out.uv = vec2f(0.0);

  let g = graves[iid];
  let cur = u.params.w;
  if (g.t > cur || g.t < u.cutoffs.y) { return out; }

  let dist = max(40.0, length(g.pos - u.eye.xyz));
  let halfW = clamp(dist * 0.012, 8.0, 220.0);
  let height = halfW * 2.5;

  let topBit = (vid == 2u || vid == 3u || vid == 5u);
  let side = select(-1.0, 1.0, vid == 1u || vid == 4u || vid == 5u);
  let worldPos = g.pos + u.right.xyz * (side * halfW) + vec3f(0.0, select(0.0, height, topBit), 0.0);
  let clip = project(worldPos);
  if (clip.w <= u.params.y) { return out; }

  out.clip = clip;
  out.uv = vec2f(side * 0.5 + 0.5, select(0.0, 1.0, topBit));
  return out;
}

@fragment fn fs(v: V) -> @location(0) vec4f {
  let x = abs(v.uv.x - 0.5) * 2.0; // 0..1 from center
  let y = v.uv.y; // 0 bottom .. 1 top
  // Rounded headstone silhouette: rectangular base + semi-circular arch top
  let inBase = y <= 0.65 && x <= 0.78;
  let archDist = length(vec2f(x / 0.78, (y - 0.65) / 0.35));
  let inArch = y > 0.65 && archDist <= 1.0;
  if (!inBase && !inArch) { discard; }

  // Subtle cross/crest engraving
  let isCrossV = x < 0.11 && y > 0.25 && y < 0.78;
  let isCrossH = abs(y - 0.60) < 0.055 && x < 0.36;
  let stone = vec3f(0.42, 0.45, 0.50) * (0.75 + 0.25 * (1.0 - x));
  let trim = vec3f(0.76, 0.80, 0.86);
  let col = select(stone, trim, isCrossV || isCrossH);
  return vec4f(col, 0.94);
}
`;
}

export function islandShaderFor(body) {
  const bendShader = shaderSetFor(body).bend;
  return `
struct U {
  eye: vec4f,
  right: vec4f,
  up: vec4f,
  forward: vec4f,
  params: vec4f,
  bend: vec4f,
  head: vec4f,
  headColor: vec4f
};
@group(0) @binding(0) var<uniform> u: U;

fn bendEye() -> vec3f { return vec3f(u.eye.x, u.eye.y, u.bend.y); }
${bendShader}

struct V {
  @builtin(position) clip: vec4f,
  @location(0) color: vec4f,
};

@vertex fn vs(@location(0) pos: vec3f, @location(1) color: vec4f) -> V {
  var out: V;
  let rel = bend(pos - u.eye.xyz, bendEye(), u.bend.x);
  let z = dot(rel, u.forward.xyz);
  let near = u.params.y;
  let far = u.params.z;
  out.clip = vec4f(
    dot(rel, u.right.xyz) / (0.55 * u.params.x),
    dot(rel, u.up.xyz) / 0.55,
    (z - near) * far / (far - near),
    z
  );
  out.color = color;
  return out;
}

@fragment fn fs(v: V) -> @location(0) vec4f {
  return v.color;
}
`;
}

function buildZephrasIslandMesh() {
  const [cx, cz] = ZEPHRAS_ISLE.center;
  const sectors = 48;
  const rings = [
    {s: 0.0, y: 42, col: [0.30, 0.52, 0.24, 1.0]},
    {s: 0.58, y: 28, col: [0.35, 0.56, 0.27, 1.0]},
    {s: 0.86, y: 8, col: [0.78, 0.70, 0.48, 1.0]},
    {s: 1.04, y: 1, col: [0.16, 0.45, 0.52, 0.75]},
  ];
  const verts = [];
  const wobble = a => 1 + 0.09 * Math.sin(a * 3 + 0.7) + 0.06 * Math.cos(a * 5 - 1.1);
  const pt = (ring, a) => {
    const w = ring.s === 0 ? 0 : wobble(a);
    return [cx + Math.cos(a) * ISLAND_RX * ring.s * w, ring.y, cz + Math.sin(a) * ISLAND_RZ * ring.s * w, ...ring.col];
  };
  for (let r = 0; r < rings.length - 1; r++) {
    const r0 = rings[r], r1 = rings[r + 1];
    for (let i = 0; i < sectors; i++) {
      const a0 = (i / sectors) * Math.PI * 2;
      const a1 = ((i + 1) / sectors) * Math.PI * 2;
      const p00 = pt(r0, a0), p01 = pt(r0, a1), p10 = pt(r1, a0), p11 = pt(r1, a1);
      verts.push(...p00, ...p10, ...p11, ...p00, ...p11, ...p01);
    }
  }
  return new Float32Array(verts);
}

function buildZephrasRealMesh(hm) {
  const {tx0, tx1, ty0, ty1, gridW, gridH, heights} = hm;
  const [kx, kz] = ZEPHRAS_ISLE.offset;
  const sx = (tx1 - tx0 + 1) / gridW;
  const sy = (ty1 - ty0 + 1) / gridH;
  const clampH = v => (v < -20 ? -10 : v);
  const posAt = (gx, gy) => {
    const wowY = (32 - (tx0 + gx * sx)) * ADT_SCALE;
    const wowX = (32 - (ty0 + gy * sy)) * ADT_SCALE;
    const h = clampH(heights[gy * gridW + gx]);
    return [kx - wowY, h, kz - wowX];
  };

  const verts = new Float32Array(gridW * gridH * 8);
  for (let gy = 0; gy < gridH; gy++) {
    for (let gx = 0; gx < gridW; gx++) {
      const [px, py, pz] = posAt(gx, gy);
      const hl = clampH(heights[gy * gridW + Math.max(0, gx - 1)]);
      const hr = clampH(heights[gy * gridW + Math.min(gridW - 1, gx + 1)]);
      const hu = clampH(heights[Math.max(0, gy - 1) * gridW + gx]);
      const hd = clampH(heights[Math.min(gridH - 1, gy + 1) * gridW + gx]);
      const step = ADT_SCALE * sx;
      let nx = hl - hr, ny = 2 * step, nz = hu - hd;
      const nl = Math.hypot(nx, ny, nz) || 1;
      const base = (gy * gridW + gx) * 8;
      verts[base] = px;
      verts[base + 1] = py;
      verts[base + 2] = pz;
      verts[base + 3] = nx / nl;
      verts[base + 4] = ny / nl;
      verts[base + 5] = nz / nl;
      verts[base + 6] = gx / (gridW - 1);
      verts[base + 7] = gy / (gridH - 1);
    }
  }

  const idxList = [];
  const hAt = i => clampH(heights[i]);
  for (let gy = 0; gy < gridH - 1; gy++) {
    for (let gx = 0; gx < gridW - 1; gx++) {
      const a = gy * gridW + gx;
      const b = a + 1;
      const c = a + gridW;
      const d = c + 1;
      if (hAt(a) > -9 && hAt(c) > -9 && hAt(b) > -9) idxList.push(a, c, b);
      if (hAt(b) > -9 && hAt(c) > -9 && hAt(d) > -9) idxList.push(b, c, d);
    }
  }
  const indices = new Uint32Array(idxList);
  return {verts, indices};
}

export function zephrasTerrainShaderFor(body) {
  const bendShader = shaderSetFor(body).bend;
  return `
struct U {
  eye: vec4f,
  right: vec4f,
  up: vec4f,
  forward: vec4f,
  params: vec4f,
  bend: vec4f,
  head: vec4f,
  headColor: vec4f
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

fn bendEye() -> vec3f { return vec3f(u.eye.x, u.eye.y, u.bend.y); }
${bendShader}

struct V {
  @builtin(position) clip: vec4f,
  @location(0) normal: vec3f,
  @location(1) uv: vec2f,
  @location(2) worldY: f32,
  @location(3) worldXZ: vec2f,
};

@vertex fn vs(@location(0) pos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f) -> V {
  var out: V;
  let rel = bend(pos - u.eye.xyz, bendEye(), u.bend.x);
  let z = dot(rel, u.forward.xyz);
  let near = u.params.y;
  let far = u.params.z;
  out.clip = vec4f(
    dot(rel, u.right.xyz) / (0.55 * u.params.x),
    dot(rel, u.up.xyz) / 0.55,
    (z - near) * far / (far - near),
    z
  );
  out.normal = normal;
  out.uv = uv;
  out.worldY = pos.y;
  out.worldXZ = pos.xz;
  return out;
}

fn zHash(p: vec2f) -> f32 {
  let h = sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453;
  return fract(h);
}

fn zNoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(zHash(i), zHash(i + vec2f(1.0, 0.0)), u.x),
    mix(zHash(i + vec2f(0.0, 1.0)), zHash(i + vec2f(1.0, 1.0)), u.x),
    u.y
  );
}

fn zCobble(p: vec2f) -> vec2f {
  let g = floor(p);
  let f = fract(p);
  var md = 8.0;
  var md2 = 8.0;
  var cid = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let cell = g + vec2f(f32(dx), f32(dy));
      let j = vec2f(zHash(cell), zHash(cell + vec2f(37.2, 19.8)));
      let pt = vec2f(f32(dx), f32(dy)) + 0.15 + 0.70 * j - f;
      let d = dot(pt, pt);
      if (d < md) {
        md2 = md;
        md = d;
        cid = zHash(cell + vec2f(11.3, 53.7));
      } else if (d < md2) {
        md2 = d;
      }
    }
  }
  let edge = sqrt(md2) - sqrt(md);
  return vec2f(edge, cid);
}

@fragment fn fs(v: V) -> @location(0) vec4f {
  if (v.worldY < -9.0) { discard; }
  let c = textureSample(tex, samp, v.uv);
  let sumRgb = c.r + c.g + c.b;
  if (sumRgb < 0.015) { discard; }
  if (v.worldY <= 0.5 && sumRgb < 0.09) { discard; }
  let borderFade = select(1.0, smoothstep(0.06, 0.15, sumRgb), v.worldY <= 1.5 && sumRgb < 0.15);
  let heightFade = smoothstep(-9.0, -0.5, v.worldY);
  let alpha = borderFade * heightFade;
  if (alpha < 0.02) { discard; }

  let dEye = length(v.worldXZ - u.eye.xz);
  let nearFade = 1.0 - smoothstep(25.0, 95.0, dEye);
  let distFade = 1.0 - smoothstep(120.0, 900.0, dEye);
  let detail = (zNoise(v.worldXZ * 0.45) * 0.50 + zNoise(v.worldXZ * 1.9) * 0.30 + zNoise(v.worldXZ * 5.2) * 0.20) - 0.5;
  let nearBlade = (zNoise(v.worldXZ * 11.0) - 0.5) * nearFade;

  let isRoad = abs(c.g - c.r) < 0.045 && (c.g - c.b) < 0.045 && c.r > 0.19 && v.worldY < 1015.0;
  var baseRgb = c.rgb * (1.0 + detail * 0.26 * distFade + nearBlade * 0.24);
  if (isRoad && nearFade > 0.01) {
    let cb = zCobble(v.worldXZ * 1.15);
    let mortar = 1.0 - smoothstep(0.03, 0.13, cb.x);
    let stoneTone = 0.84 + 0.30 * cb.y;
    let stoneCol = c.rgb * stoneTone * (1.0 + detail * 0.15) * (1.0 - mortar * 0.48);
    baseRgb = mix(baseRgb, stoneCol, nearFade * 0.85);
  }

  let sun = normalize(vec3f(-0.3, 1.0, 0.4));
  let light = 0.55 + 0.45 * max(dot(normalize(v.normal), sun), 0.0);
  return vec4f(baseRgb * light * alpha, alpha);
}
`;
}

async function loadRealZephras(r, body) {
  try {
    const [hmRes, imgRes] = await Promise.all([
      fetch('./zephras-heightmap.json'),
      fetch('./zephras-minimap.png'),
    ]);
    if (!hmRes.ok || !imgRes.ok) return;
    const hm = await hmRes.json();
    const blob = await imgRes.blob();
    const bmp = await createImageBitmap(blob);
    loadedZephras = hm;

    const {verts, indices} = buildZephrasRealMesh(hm);
    const mod = await r.shader(zephrasTerrainShaderFor(body));
    const pipeline = await r.device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: {
        module: mod,
        entryPoint: 'vs',
        buffers: [{
          arrayStride: 32,
          attributes: [
            {shaderLocation: 0, offset: 0, format: 'float32x3'},
            {shaderLocation: 1, offset: 12, format: 'float32x3'},
            {shaderLocation: 2, offset: 24, format: 'float32x2'},
          ],
        }],
      },
      fragment: {
        module: mod,
        entryPoint: 'fs',
        targets: [{
          format: r.format,
          blend: {
            color: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
            alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
          },
        }],
      },
      primitive: {topology: 'triangle-list', cullMode: 'none'},
      depthStencil: DEPTH_STATE.particles,
    });

    const tex = r.device.createTexture({
      size: [bmp.width, bmp.height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    r.device.queue.copyExternalImageToTexture({source: bmp}, {texture: tex}, [bmp.width, bmp.height]);
    bmp.close();

    const samp = r.device.createSampler({minFilter: 'linear', magFilter: 'linear'});
    const vbuf = r.device.createBuffer({size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST});
    r.device.queue.writeBuffer(vbuf, 0, verts);
    const ibuf = r.device.createBuffer({size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST});
    r.device.queue.writeBuffer(ibuf, 0, indices);

    r.zephrasReal = {
      pipeline,
      vbuf,
      ibuf,
      indexCount: indices.length,
      group: r.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          {binding: 0, resource: {buffer: r.timelapseUniform}},
          {binding: 1, resource: tex.createView()},
          {binding: 2, resource: samp},
        ],
      }),
    };
    if (r.timelapseState) r.timelapseState.heightRefreshAt = 0;
  } catch { /* local-only assets optional; stylized pad remains */ }
}

export async function initTimelapse(r) {
  const body = activeBody();
  r.timelapseUniform = r.device.createBuffer({size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
  void loadRealZephras(r, body);
  const islandMod = await r.shader(islandShaderFor(body));
  r.timelapseIslandPipeline = await r.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {
      module: islandMod,
      entryPoint: 'vs',
      buffers: [{
        arrayStride: 28,
        attributes: [
          {shaderLocation: 0, offset: 0, format: 'float32x3'},
          {shaderLocation: 1, offset: 12, format: 'float32x4'},
        ],
      }],
    },
    fragment: {
      module: islandMod,
      entryPoint: 'fs',
      targets: [{
        format: r.format,
        blend: {
          color: {srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha'},
          alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
        },
      }],
    },
    primitive: {topology: 'triangle-list', cullMode: 'none'},
    depthStencil: DEPTH_STATE.particles,
  });
  const islandVerts = buildZephrasIslandMesh();
  r.timelapseIslandCount = islandVerts.length / 7;
  r.timelapseIslandBuffer = r.device.createBuffer({size: islandVerts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST});
  r.device.queue.writeBuffer(r.timelapseIslandBuffer, 0, islandVerts);
  r.timelapseIslandGroup = r.device.createBindGroup({
    layout: r.timelapseIslandPipeline.getBindGroupLayout(0),
    entries: [{binding: 0, resource: {buffer: r.timelapseUniform}}],
  });
  const trailMod = await r.shader(timelapseShaderFor(body));
  r.timelapsePipeline = await r.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {module: trailMod, entryPoint: 'vs'},
    fragment: {
      module: trailMod,
      entryPoint: 'fs',
      targets: [{
        format: r.format,
        blend: {
          color: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
          alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
        },
      }],
    },
    primitive: {topology: 'triangle-list', cullMode: 'none'},
    depthStencil: DEPTH_STATE.particles,
  });

  const markerMod = await r.shader(markerShaderFor(body));
  r.timelapseMarkerPipeline = await r.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {module: markerMod, entryPoint: 'vs'},
    fragment: {
      module: markerMod,
      entryPoint: 'fs',
      targets: [{
        format: r.format,
        blend: {
          color: {srcFactor: 'one', dstFactor: 'one'},
          alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
        },
      }],
    },
    primitive: {topology: 'triangle-list', cullMode: 'none'},
    depthStencil: DEPTH_STATE.particles,
  });

  const graveMod = await r.shader(gravestoneShaderFor(body));
  r.timelapseGravePipeline = await r.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {module: graveMod, entryPoint: 'vs'},
    fragment: {
      module: graveMod,
      entryPoint: 'fs',
      targets: [{
        format: r.format,
        blend: {
          color: {srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha'},
          alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
        },
      }],
    },
    primitive: {topology: 'triangle-list', cullMode: 'none'},
    depthStencil: DEPTH_STATE.particles,
  });

  const lvlMod = await r.shader(levelUpShaderFor(body));
  r.timelapseLevelUpPipeline = await r.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {module: lvlMod, entryPoint: 'vs'},
    fragment: {
      module: lvlMod,
      entryPoint: 'fs',
      targets: [{
        format: r.format,
        blend: {
          color: {srcFactor: 'one', dstFactor: 'one'},
          alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
        },
      }],
    },
    primitive: {topology: 'triangle-list', cullMode: 'none'},
    depthStencil: DEPTH_STATE.particles,
  });
  r.timelapseLevelUpGroup = r.device.createBindGroup({
    layout: r.timelapseLevelUpPipeline.getBindGroupLayout(0),
    entries: [{binding: 0, resource: {buffer: r.timelapseUniform}}],
  });

  const photoMod = await r.shader(photoShaderFor(body));
  r.timelapsePhotoPipeline = await r.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {module: photoMod, entryPoint: 'vs'},
    fragment: {
      module: photoMod,
      entryPoint: 'fs',
      targets: [{
        format: r.format,
        blend: {
          color: {srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha'},
          alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
        },
      }],
    },
    primitive: {topology: 'triangle-list', cullMode: 'none'},
    depthStencil: DEPTH_STATE.particles,
  });
  r.timelapsePhotoSampler = r.device.createSampler({minFilter: 'linear', magFilter: 'linear'});
}

const PHOTO_ATLAS_W = 2048, PHOTO_ATLAS_H = 2048, PHOTO_SLOT_W = 128, PHOTO_SLOT_H = 72;
const PHOTO_COLS = 16, PHOTO_MAX_SLOTS = 16 * 28; // 448 slots

async function loadScreenshotAtlas(r, ts, photoMilestones, atlas) {
  const uniqueImgs = [];
  const imgToSlot = new Map();
  for (const m of photoMilestones) {
    if (!imgToSlot.has(m.img) && uniqueImgs.length < PHOTO_MAX_SLOTS) {
      imgToSlot.set(m.img, uniqueImgs.length);
      uniqueImgs.push(m.img);
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = PHOTO_SLOT_W;
  canvas.height = PHOTO_SLOT_H;
  const ctx = canvas.getContext('2d');

  for (let start = 0; start < uniqueImgs.length; start += 16) {
    if (r.timelapseState !== ts) return;
    const batch = uniqueImgs.slice(start, start + 16);
    await Promise.all(batch.map(async (url, off) => {
      const i = start + off;
      try {
        const res = await fetch(url);
        if (!res.ok) return;
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        if (r.timelapseState !== ts) { bmp.close(); return; }
        ctx.drawImage(bmp, 0, 0, PHOTO_SLOT_W, PHOTO_SLOT_H);
        bmp.close();
        const col = i % PHOTO_COLS;
        const row = Math.floor(i / PHOTO_COLS);
        r.device.queue.copyExternalImageToTexture(
          {source: canvas},
          {texture: atlas, origin: [col * PHOTO_SLOT_W, row * PHOTO_SLOT_H]},
          [PHOTO_SLOT_W, PHOTO_SLOT_H],
        );
        ts.photoLoadedCount++;
      } catch { /* skip missing thumbnail */ }
    }));
  }
}

export function setTimelapseData(r, data) {
  r.timelapseTrailBuffer?.destroy();
  r.timelapseMarkerBuffer?.destroy();
  r.timelapseGraveBuffer?.destroy();
  r.timelapsePhotoBuffer?.destroy();
  r.timelapsePhotoAtlas?.destroy();
  r.timelapseHeadBuffer?.destroy();
  r.timelapseState = undefined;
  if (!data || !data.pointCount) return;

  const body = activeFramedBody();
  const n = data.pointCount;
  const trailFloats = new Float32Array(n * TRAIL_FLOATS);
  for (let i = 0; i < n; i++) {
    const base = i * TRAIL_FLOATS;
    const onCont = (data.pFlags[i] & 1) !== 0;
    const isBreak = (data.pFlags[i] & 2) !== 0;
    const x = data.px[i];
    const z = data.pz[i];
    const g = onCont ? sampleGround(r.heightGrid, x, z, body, r.cameraFloor) : {y: 0, exact: false};
    const info = trackInfo(data.pTrack[i]);
    const y = onCont ? g.y + trailAltitude(data.pTrack[i], g.exact) : 0;
    trailFloats[base] = x;
    trailFloats[base + 1] = y;
    trailFloats[base + 2] = z;
    trailFloats[base + 3] = data.pActive[i];
    const col = info.color;
    trailFloats[base + 4] = col[0];
    trailFloats[base + 5] = col[1];
    trailFloats[base + 6] = col[2];
    trailFloats[base + 7] = !onCont ? 0.0 : (isBreak ? -col[3] : col[3]);
  }

  const trailBuffer = r.device.createBuffer({
    size: Math.max(32, trailFloats.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  r.device.queue.writeBuffer(trailBuffer, 0, trailFloats);

  const visibleMilestones = data.milestones.filter(m => m.onContinent && MILESTONE_COLORS[m.type]);
  const markerCount = visibleMilestones.length;
  const markerFloats = new Float32Array(Math.max(1, markerCount) * MARKER_FLOATS);
  for (let i = 0; i < markerCount; i++) {
    const m = visibleMilestones[i];
    const base = i * MARKER_FLOATS;
    const col = MILESTONE_COLORS[m.type];
    markerFloats[base] = m.x;
    markerFloats[base + 1] = sampleHeightAt(r.heightGrid, m.x, m.z, body, r.cameraFloor);
    markerFloats[base + 2] = m.z;
    markerFloats[base + 3] = m.activeTime;
    markerFloats[base + 4] = col[0];
    markerFloats[base + 5] = col[1];
    markerFloats[base + 6] = col[2];
    markerFloats[base + 7] = col[3];
  }

  const markerBuffer = r.device.createBuffer({
    size: Math.max(32, markerFloats.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  r.device.queue.writeBuffer(markerBuffer, 0, markerFloats);

  // Buffer for glowing head beacon + zoom-scaled level-up burst (2 markers = 64 bytes).
  const headBuffer = r.device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const graveMilestones = data.milestones.filter(m => m.onContinent && m.type === 'PlayerDeath');
  const graveCount = graveMilestones.length;
  const graveFloats = new Float32Array(Math.max(1, graveCount) * MARKER_FLOATS);
  for (let i = 0; i < graveCount; i++) {
    const m = graveMilestones[i];
    const base = i * MARKER_FLOATS;
    graveFloats[base] = m.x;
    graveFloats[base + 1] = sampleHeightAt(r.heightGrid, m.x, m.z, body, r.cameraFloor);
    graveFloats[base + 2] = m.z;
    graveFloats[base + 3] = m.activeTime;
    graveFloats[base + 4] = 0.7;
    graveFloats[base + 5] = 0.75;
    graveFloats[base + 6] = 0.85;
    graveFloats[base + 7] = 1.0;
  }
  const graveBuffer = r.device.createBuffer({
    size: Math.max(32, graveFloats.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  r.device.queue.writeBuffer(graveBuffer, 0, graveFloats);

  const photoMilestones = data.milestones.filter(m => m.onContinent && m.type === 'Screenshot' && m.img);
  const photoCount = photoMilestones.length;
  const photoFloats = new Float32Array(Math.max(1, photoCount) * MARKER_FLOATS);
  const uniqueImgs = new Map();
  let slotIdx = 0;
  for (let i = 0; i < photoCount; i++) {
    const m = photoMilestones[i];
    let slot = uniqueImgs.get(m.img);
    if (slot === undefined) {
      slot = Math.min(PHOTO_MAX_SLOTS - 1, slotIdx++);
      uniqueImgs.set(m.img, slot);
    }
    const col = slot % PHOTO_COLS;
    const row = Math.floor(slot / PHOTO_COLS);
    const base = i * MARKER_FLOATS;
    photoFloats[base] = m.x;
    photoFloats[base + 1] = sampleHeightAt(r.heightGrid, m.x, m.z, body, r.cameraFloor);
    photoFloats[base + 2] = m.z;
    photoFloats[base + 3] = m.activeTime;
    photoFloats[base + 4] = (col * PHOTO_SLOT_W + 1) / PHOTO_ATLAS_W;
    photoFloats[base + 5] = (row * PHOTO_SLOT_H + 1) / PHOTO_ATLAS_H;
    photoFloats[base + 6] = (PHOTO_SLOT_W - 2) / PHOTO_ATLAS_W;
    photoFloats[base + 7] = (PHOTO_SLOT_H - 2) / PHOTO_ATLAS_H;
  }
  const photoBuffer = r.device.createBuffer({
    size: Math.max(32, photoFloats.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  r.device.queue.writeBuffer(photoBuffer, 0, photoFloats);
  const photoAtlas = r.device.createTexture({
    size: [PHOTO_ATLAS_W, PHOTO_ATLAS_H],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });

  r.timelapseTrailBuffer = trailBuffer;
  r.timelapseMarkerBuffer = markerBuffer;
  r.timelapseGraveBuffer = graveBuffer;
  r.timelapsePhotoBuffer = photoBuffer;
  r.timelapsePhotoAtlas = photoAtlas;
  r.timelapseHeadBuffer = headBuffer;

  r.timelapseGroup = r.device.createBindGroup({
    layout: r.timelapsePipeline.getBindGroupLayout(0),
    entries: [
      {binding: 0, resource: {buffer: r.timelapseUniform}},
      {binding: 1, resource: {buffer: trailBuffer}},
    ],
  });
  r.timelapseMarkerGroup = r.device.createBindGroup({
    layout: r.timelapseMarkerPipeline.getBindGroupLayout(0),
    entries: [
      {binding: 0, resource: {buffer: r.timelapseUniform}},
      {binding: 1, resource: {buffer: markerBuffer}},
    ],
  });
  r.timelapseGraveGroup = r.device.createBindGroup({
    layout: r.timelapseGravePipeline.getBindGroupLayout(0),
    entries: [
      {binding: 0, resource: {buffer: r.timelapseUniform}},
      {binding: 1, resource: {buffer: graveBuffer}},
    ],
  });
  if (r.timelapsePhotoPipeline) {
    r.timelapsePhotoGroup = r.device.createBindGroup({
      layout: r.timelapsePhotoPipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: r.timelapseUniform}},
        {binding: 1, resource: {buffer: photoBuffer}},
        {binding: 2, resource: photoAtlas.createView()},
        {binding: 3, resource: r.timelapsePhotoSampler},
      ],
    });
  }
  r.timelapseHeadGroup = r.device.createBindGroup({
    layout: r.timelapseMarkerPipeline.getBindGroupLayout(0),
    entries: [
      {binding: 0, resource: {buffer: r.timelapseUniform}},
      {binding: 1, resource: {buffer: headBuffer}},
    ],
  });

  r.timelapseState = {
    data,
    trailFloats,
    markerFloats,
    graveFloats,
    photoFloats,
    visibleMilestones,
    graveMilestones,
    photoMilestones,
    pointCount: n,
    markerCount,
    graveCount,
    photoCount,
    photoLoadedCount: 0,
    currentTime: 0,
    trailMinTime: 0,
    markerMinTime: 0,
    visibleSegments: 0,
    trailWidthPx: 4.5,
    showMarkers: true,
    heightRefreshAt: performance.now(),
  };
  if (photoCount > 0) void loadScreenshotAtlas(r, r.timelapseState, photoMilestones, photoAtlas);
}

/** Re-samples trail/marker Y from heightGrid periodically as far terrain streams in. */
function refreshHeightsIfNeeded(r, ts) {
  const now = performance.now();
  if (now - ts.heightRefreshAt < 2000) return;
  ts.heightRefreshAt = now;
  const body = activeFramedBody();
  const {data, trailFloats, markerFloats, graveFloats, photoFloats, visibleMilestones, graveMilestones, photoMilestones} = ts;
  for (let i = 0; i < data.pointCount; i++) {
    if ((data.pFlags[i] & 1) === 0) continue;
    const base = i * TRAIL_FLOATS;
    const g = sampleGround(r.heightGrid, data.px[i], data.pz[i], body, r.cameraFloor);
    trailFloats[base + 1] = g.y + trailAltitude(data.pTrack[i], g.exact);
  }
  r.device.queue.writeBuffer(r.timelapseTrailBuffer, 0, trailFloats);
  for (let i = 0; i < visibleMilestones.length; i++) {
    const m = visibleMilestones[i];
    markerFloats[i * MARKER_FLOATS + 1] = sampleHeightAt(r.heightGrid, m.x, m.z, body, r.cameraFloor);
  }
  if (visibleMilestones.length) r.device.queue.writeBuffer(r.timelapseMarkerBuffer, 0, markerFloats);
  for (let i = 0; i < graveMilestones.length; i++) {
    const m = graveMilestones[i];
    graveFloats[i * MARKER_FLOATS + 1] = sampleHeightAt(r.heightGrid, m.x, m.z, body, r.cameraFloor);
  }
  if (graveMilestones.length) r.device.queue.writeBuffer(r.timelapseGraveBuffer, 0, graveFloats);
  for (let i = 0; i < photoMilestones.length; i++) {
    const m = photoMilestones[i];
    photoFloats[i * MARKER_FLOATS + 1] = sampleHeightAt(r.heightGrid, m.x, m.z, body, r.cameraFloor);
  }
  if (photoMilestones.length) r.device.queue.writeBuffer(r.timelapsePhotoBuffer, 0, photoFloats);
}

export function drawTimelapse(r, encoder, near, pf) {
  const ts = r.timelapseState;
  if (!ts || !r.timelapsePipeline || !r.view || ts.pointCount < 2) return;

  refreshHeightsIfNeeded(r, ts);

  const eyeZ = r.view.eye[2] + (activeBody().centre[1] - activeFramedBody().centre[1]);
  const u = new Float32Array(36);
  u.set([...r.view.eye, 0], 0);
  u.set([...r.view.right, 0], 4);
  u.set([...r.view.up, 0], 8);
  u.set([...r.view.look, 0], 12);
  u.set([r.view.aspect, near, 200000, ts.currentTime], 16);
  u.set([pf.bend, eyeZ, ts.trailWidthPx, r.canvas.height], 20);
  if (ts.headPos) {
    const body = activeFramedBody();
    const hy = sampleHeightAt(r.heightGrid, ts.headPos[0], ts.headPos[2], body, r.cameraFloor);
    u.set([ts.headPos[0], hy, ts.headPos[2], ts.levelUpProgress ?? 0], 24);
    u.set(ts.headColor ?? [1, 1, 1, 1], 28);
  }
  u.set([ts.trailMinTime ?? 0, ts.markerMinTime ?? 0, 0, 0], 32);
  r.device.queue.writeBuffer(r.timelapseUniform, 0, u);

  if (ts.headPos) {
    const body = activeFramedBody();
    const hy = sampleHeightAt(r.heightGrid, ts.headPos[0], ts.headPos[2], body, r.cameraFloor);
    const headData = new Float32Array(16);
    headData.set([ts.headPos[0], hy, ts.headPos[2], ts.currentTime, 1.0, 0.95, 0.55, 1.0], 0);
    r.device.queue.writeBuffer(r.timelapseHeadBuffer, 0, headData);
  }

  const segCount = Math.min(ts.pointCount - 1, Math.max(0, ts.visibleSegments));
  const pass = encoder.beginRenderPass({
    colorAttachments: [{view: r.context.getCurrentTexture().createView(), loadOp: 'load', storeOp: 'store'}],
    depthStencilAttachment: depthAttachment('fx', r.depth.createView()),
  });

  if (r.tiles.size === 0) {
    if (r.zephrasReal) {
      pass.setPipeline(r.zephrasReal.pipeline);
      pass.setBindGroup(0, r.zephrasReal.group);
      pass.setVertexBuffer(0, r.zephrasReal.vbuf);
      pass.setIndexBuffer(r.zephrasReal.ibuf, 'uint32');
      pass.drawIndexed(r.zephrasReal.indexCount);
    } else if (r.timelapseIslandPipeline && r.timelapseIslandCount) {
      pass.setPipeline(r.timelapseIslandPipeline);
      pass.setBindGroup(0, r.timelapseIslandGroup);
      pass.setVertexBuffer(0, r.timelapseIslandBuffer);
      pass.draw(r.timelapseIslandCount);
    }
  }

  if (segCount > 0 && ts.trailWidthPx !== 0) {
    pass.setPipeline(r.timelapsePipeline);
    pass.setBindGroup(0, r.timelapseGroup);
    pass.draw(6, segCount);
  }

  if (ts.showMarkers && ts.markerCount > 0) {
    pass.setPipeline(r.timelapseMarkerPipeline);
    pass.setBindGroup(0, r.timelapseMarkerGroup);
    pass.draw(6, ts.markerCount);
  }

  if (ts.showMarkers && ts.graveCount > 0 && r.timelapseGravePipeline) {
    pass.setPipeline(r.timelapseGravePipeline);
    pass.setBindGroup(0, r.timelapseGraveGroup);
    pass.draw(6, ts.graveCount);
  }

  if (ts.showMarkers && ts.photoCount > 0 && r.timelapsePhotoPipeline && r.timelapsePhotoGroup) {
    pass.setPipeline(r.timelapsePhotoPipeline);
    pass.setBindGroup(0, r.timelapsePhotoGroup);
    pass.draw(6, ts.photoCount);
  }

  if (ts.headPos) {
    if (ts.showHeadBeacon !== false) {
      pass.setPipeline(r.timelapseMarkerPipeline);
      pass.setBindGroup(0, r.timelapseHeadGroup);
      pass.draw(6, 1);
    }

    if (ts.levelUpProgress > 0 && ts.levelUpProgress < 1 && r.timelapseLevelUpPipeline) {
      pass.setPipeline(r.timelapseLevelUpPipeline);
      pass.setBindGroup(0, r.timelapseLevelUpGroup);
      pass.draw(6, 15);
    }
  }

  pass.end();
}
