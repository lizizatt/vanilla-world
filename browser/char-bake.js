// Character geoset selection, 512x512 skin/armor texture baking, and timeline equipment resolution.

export function equipmentAt(gearChanges, activeTime) {
  const eq = {};
  if (!Array.isArray(gearChanges) || !gearChanges.length) return eq;
  for (let i = 0; i < gearChanges.length; i++) {
    const g = gearChanges[i];
    if (g.activeTime > activeTime) break;
    if (g.itemId) eq[g.slot] = g.itemId;
    else delete eq[g.slot];
  }
  return eq;
}

export function equipmentKey(eq) {
  const keys = Object.keys(eq).sort((a, b) => Number(a) - Number(b));
  return keys.map(k => `${k}:${eq[k]}`).join(',');
}

export const characterTextureKeys=Object.freeze({skin:'__char_skin__',hair:'__char_hair__',eyes:'__char_eyes__'});

export function batchTexturePath(batch,txid=[]) {
  const fdid=batch.texFdid||txid[batch.texIndex];
  return fdid?`wowf\\tex\\${fdid}.blp`:batch.texture;
}

export function assignBatchTextures(batches,{txid=[],eyeTexIndices=[],eyeTexFdids=[]}={}) {
  return batches.map(batch=>{
    const path=batchTexturePath(batch,txid);
    const fdid=batch.texFdid||txid[batch.texIndex];
    const {skin,hair,eyes}=characterTextureKeys;
    const isEye=eyeTexIndices.includes(batch.texIndex)||eyeTexFdids.includes(fdid)||/eyes?|eyeglow/i.test(batch.texture??'');
    const isHair=batch.texType===6||(batch.texType===7&&batch.blend!=='add');
    const texture=batch.texType===1?skin:isHair?hair:isEye?eyes:path;
    return {...batch,texture};
  });
}

export function geosetsForEquipment(eq, gearManifest) {
  const items = gearManifest?.items || {};
  const chest = items[eq[5]];
  const legs = items[eq[7]];
  const boots = items[eq[8]];
  const gloves = items[eq[10]];
  const cloak = items[eq[15]];

  const hasRobe = !!chest?.isRobe || !!legs?.isRobe;
  const geosets = [
    0,    // Body
    7,    // Classic long Elf hairstyle (342 indices)
    102,  // Facial features
    401,  // Gloves/wrists base
    501,  // Boots base
    701,  // Ears
    801,  // Sleeves
    901,  // Kneepads/trousers
    1001, // Torso/chest
    1101, // Torso/waist
    1201, // Tabard/belt base
    1301, // Trousers / robe base
    1501, // Cloak
    1701, // Eyeglow
  ];
  if (hasRobe) geosets.push(1302);
  if (gloves) geosets[3] = 402;
  if (boots) geosets[4] = 502;
  if (cloak) geosets[12] = 1502;
  return geosets;
}

// Classic 1.12.1 512x512 CharComponentTextureLayouts UV regions.
const REGIONS = Object.freeze({
  armUpper:   [0,   0,   256, 128], // slot 5/4
  armLower:   [0,   128, 256, 128], // slot 9/10/5
  hand:       [0,   256, 256, 64],  // slot 10
  torsoUpper: [256, 0,   256, 128], // slot 5/4
  torsoLower: [256, 128, 256, 128], // slot 5/6 (waist/hips/pelvis)
  legUpper:   [256, 256, 256, 128], // slot 7/5
  legLower:   [256, 384, 256, 64],  // slot 8/7
  foot:       [256, 448, 256, 64],  // slot 8
});

// Retail/MD21 HD 512x512 UV regions (body/armor on left half x: 0..256; face/head on right half x: 256..512).
const HD_REGIONS = Object.freeze({
  armUpper:   [0,   0,   128, 128],
  armLower:   [0,   128, 128, 128],
  hand:       [0,   256, 128, 64],
  torsoUpper: [128, 0,   128, 128],
  torsoLower: [128, 128, 128, 128],
  legUpper:   [0,   256, 256, 128],
  legLower:   [0,   384, 256, 64],
  foot:       [0,   448, 256, 64],
  beltBand:   [0,   224, 256, 32],
});

function fillRect(rgba, w, x0, y0, rw, rh, rgb, trimRgb) {
  const r = Math.round(rgb[0] * 255), g = Math.round(rgb[1] * 255), b = Math.round(rgb[2] * 255);
  const tr = Math.round(trimRgb[0] * 255), tg = Math.round(trimRgb[1] * 255), tb = Math.round(trimRgb[2] * 255);
  for (let y = y0; y < y0 + rh; y++) {
    const isBorder = y < y0 + 3 || y >= y0 + rh - 3;
    for (let x = x0; x < x0 + rw; x++) {
      const idx = (y * w + x) * 4;
      const edge = isBorder || x < x0 + 3 || x >= x0 + rw - 3;
      rgba[idx] = edge ? tr : r;
      rgba[idx + 1] = edge ? tg : g;
      rgba[idx + 2] = edge ? tb : b;
      rgba[idx + 3] = 255;
    }
  }
}

export function bakeCharacterSkin(eq, gearManifest, width = 512, height = 512, baseSkin = null) {
  const rgba = new Uint8Array(width * height * 4);
  if (baseSkin?.rgba && baseSkin.width > 0 && baseSkin.height > 0) {
    const sw = baseSkin.width, sh = baseSkin.height, src = baseSkin.rgba;
    for (let y = 0; y < height; y++) {
      const sy = Math.min(sh - 1, Math.floor((y * sh) / height));
      for (let x = 0; x < width; x++) {
        const sx = Math.min(sw - 1, Math.floor((x * sw) / width));
        const si = (sy * sw + sx) * 4;
        const di = (y * width + x) * 4;
        const a = src[si + 3];
        if (a > 20) {
          rgba[di] = src[si];
          rgba[di + 1] = src[si + 1];
          rgba[di + 2] = src[si + 2];
          rgba[di + 3] = 255;
        } else {
          rgba[di] = 228;
          rgba[di + 1] = 192;
          rgba[di + 2] = 178;
          rgba[di + 3] = 255;
        }
      }
    }
  } else if (baseSkin instanceof Uint8Array && baseSkin.length === rgba.length) {
    rgba.set(baseSkin);
  } else {
    // Base Sky Elf fair skin tone with subtle vertical shading
    for (let y = 0; y < height; y++) {
      const shade = 0.94 + 0.06 * Math.sin((y / height) * Math.PI);
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        rgba[idx] = Math.round(228 * shade);
        rgba[idx + 1] = Math.round(192 * shade);
        rgba[idx + 2] = Math.round(178 * shade);
        rgba[idx + 3] = 255;
      }
    }
    // Paint crisp Sky Elf facial features in NightElfFemale half-face UV (mirrored across x=0, y: 370..480)
    if (width === 512 && height === 512) {
      const blendPx = (px, py, r, g, b, a) => {
        if (px < 0 || px >= 160 || py < 350 || py >= 512 || a <= 0) return;
        const idx = (py * width + px) * 4;
        const inv = 1 - a;
        rgba[idx] = Math.round(rgba[idx] * inv + r * a);
        rgba[idx + 1] = Math.round(rgba[idx + 1] * inv + g * a);
        rgba[idx + 2] = Math.round(rgba[idx + 2] * inv + b * a);
      };
      // Eye center at x=36 (u=0.07), y=417 (v=0.815); eyebrow at y=396 (v=0.773)
      for (let dy = -12; dy <= 10; dy++) {
        for (let dx = -16; dx <= 18; dx++) {
          const x = 36 + dx, y = 417 + dy;
          const ex = dx / 13, ey = dy / 7;
          const er = Math.hypot(ex, ey);
          if (er <= 1.0) {
            const ir = Math.hypot(dx / 6.5, dy / 6.5);
            if (ir <= 0.38) {
              blendPx(x, y, 16, 36, 62, 0.95); // pupil
            } else if (ir <= 0.95) {
              blendPx(x, y, 110, 210, 255, 0.95); // sky-blue iris
            } else {
              blendPx(x, y, 225, 240, 250, 0.9); // sclera
            }
          }
          if (er <= 1.15 && dy <= -2 && dy >= -6) {
            blendPx(x, y, 42, 48, 66, 0.88); // upper lash
          }
          const browY = -20 + Math.abs(dx - 2) * 0.25;
          if (Math.abs(dy - browY) <= 2.4 && Math.abs(dx) <= 15) {
            blendPx(x, y, 165, 130, 72, 0.9); // warm dark-blonde eyebrow
          }
        }
      }
      // Subtle nose bridge & nostril shadow along centerline (x=0..10, y=405..442)
      for (let y = 405; y <= 442; y++) {
        for (let x = 0; x <= 10; x++) {
          blendPx(x, y, 175, 130, 118, 0.18 * (1 - x / 11));
        }
      }
      // Soft rose lips (center x=0..20, y=456)
      for (let dy = -6; dy <= 6; dy++) {
        for (let x = 0; x <= 20; x++) {
          const lr = Math.hypot(x / 20, dy / 5.5);
          if (lr <= 1.0) {
            const line = Math.abs(dy) <= 1 ? 0.58 : 0.38;
            blendPx(x, 456 + dy, 176, 98, 102, line * (1 - lr * 0.4));
          }
        }
      }
    }
  }

  const items = gearManifest?.items || {};
  const chest = items[eq[5]] || items[eq[4]] || {color: [0.14, 0.42, 0.56], isRobe: false};
  const belt = items[eq[6]] || {color: [0.36, 0.24, 0.14]};
  const legs = items[eq[7]] || {color: [0.14, 0.42, 0.56]};
  const boots = items[eq[8]] || {color: [0.32, 0.22, 0.14]};
  const bracers = items[eq[9]];
  const gloves = items[eq[10]];

  const reg = gearManifest?.skyElfNative ? HD_REGIONS : REGIONS;
  const goldTrim = [0.88, 0.74, 0.34];
  const creamTrim = [0.82, 0.76, 0.62];
  fillRect(rgba, width, ...reg.torsoUpper, chest.color, goldTrim);
  fillRect(rgba, width, ...reg.armUpper, chest.color, goldTrim);
  fillRect(rgba, width, ...reg.armLower, bracers ? bracers.color : chest.color, goldTrim);
  fillRect(rgba, width, ...reg.torsoLower, chest.color, goldTrim);
  // Belt sash across the waist band of torsoLower
  fillRect(rgba, width, ...(reg.beltBand || [256, 192, 256, 32]), belt.color, goldTrim);
  if (chest.isRobe) {
    fillRect(rgba, width, ...reg.legUpper, chest.color, goldTrim);
    fillRect(rgba, width, ...reg.legLower, chest.color, goldTrim);
  } else {
    fillRect(rgba, width, ...reg.legUpper, legs.color, goldTrim);
    fillRect(rgba, width, ...reg.legLower, legs.color, goldTrim);
  }
  if (gloves) {
    fillRect(rgba, width, ...reg.hand, gloves.color, goldTrim);
  }
  fillRect(rgba, width, ...reg.foot, boots.color, creamTrim);
  return rgba;
}
