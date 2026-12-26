// Exports Sky Elf Female M2 + gear-manifest.json for Sarene-Apollo's gearChanges
// into runtime/browser/wowf/ (never committed).
import fs from 'node:fs';
import path from 'node:path';
import { WowfCasc } from './wowf-casc.mjs';
import { convertMd21ToMd20, listChunks } from './wowf-convert.mjs';

const OUT_DIR = path.resolve('runtime/browser/wowf');
const TIMELAPSE_JSON = process.env.TIMELAPSE_JSON || 'C:\\Users\\liz\\Downloads\\sarene-apollo-timelapse-2.json';

// High/Sky Elf Female (1734034) with fallback to Blood Elf Female HD (1100258) / Void Elf Female (1890763).
const SKY_ELF_CANDIDATES = [1734034, 1100258, 1890763];

function chunk(bytes, magic) {
  const c=bytes&&listChunks(bytes,false).find(c=>c.magic===magic);
  return c&&bytes.subarray(c.off,c.off+c.size);
}

function exportNative(casc, model, m2, skin, skinBytes) {
  const native={model,skin,anims:[]};
  const write=(fdid,ext,bytes)=>fs.writeFileSync(path.join(OUT_DIR,'m2',`${fdid}.${ext}`),bytes);
  const skel=chunk(m2,'SKID')?.readUInt32LE(0);
  const skelBytes=skel&&casc.readByFdid(skel);
  const parentSkel=chunk(skelBytes,'SKPD')?.readUInt32LE(8);
  const parentBytes=parentSkel&&casc.readByFdid(parentSkel);
  if(skel&&!skelBytes||parentSkel&&!parentBytes)throw Error('Sky Elf skeleton unavailable');
  if(skelBytes){write(skel,'skel',skelBytes);native.skel=skel;}
  if(parentBytes){write(parentSkel,'skel',parentBytes);native.parentSkel=parentSkel;}

  const sequenceBytes=parentBytes||skelBytes?chunk(parentBytes||skelBytes,'SKS1'):chunk(m2,'MD21');
  const offset=parentBytes||skelBytes?8:0x1c;
  const ids=new Set([0,4,5]),needed=new Set();
  if(sequenceBytes&&sequenceBytes.length>=offset+8){
    const count=sequenceBytes.readUInt32LE(offset),start=sequenceBytes.readUInt32LE(offset+4),stride=64;
    if(start+count*stride<=sequenceBytes.length)for(let i=0;i<count;i++){
      let at=start+i*stride;
      if(!ids.has(sequenceBytes.readUInt16LE(at)))continue;
      const seen=new Set();
      while(at>=start&&at<start+count*stride&&!seen.has(at)){
        seen.add(at);
        const flags=sequenceBytes.readUInt32LE(at+12);
        if(!(flags&0x40)){
          if(!(flags&0x20))needed.add(`${sequenceBytes.readUInt16LE(at)}:${sequenceBytes.readUInt16LE(at+2)}`);
          break;
        }
        at=start+sequenceBytes.readUInt16LE(at+0x3c)*stride;
      }
    }
  }
  const anims=new Map();
  for(const bytes of [m2,skelBytes,parentBytes]){
    const afid=chunk(bytes,'AFID');
    if(!afid)continue;
    for(let p=0;p+8<=afid.length;p+=8){
      const animId=afid.readUInt16LE(p),subAnimId=afid.readUInt16LE(p+2),fdid=afid.readUInt32LE(p+4);
      const key=`${animId}:${subAnimId}`;
      if(fdid&&needed.has(key))anims.set(key,{animId,subAnimId,fdid});
    }
  }
  for(const anim of anims.values()){
    const bytes=casc.readByFdid(anim.fdid);
    if(bytes){write(anim.fdid,'anim',bytes);native.anims.push(anim);}
  }
  write(model,'m2',m2);
  write(skin,'skin',skinBytes);
  return native;
}

function inferGearVisual(item) {
  const name = String(item.label || '').toLowerCase();
  const type = String(item.itemType || '').toLowerCase();
  const sub = String(item.itemSubType || '').toLowerCase();
  const slot = item.slot;
  const rarity = item.rarity ?? 1;

  // Palette based on item name / rarity
  let color = [0.55, 0.52, 0.48];
  if (name.includes('dreadmist') || name.includes('shadow') || name.includes('fel')) color = [0.28, 0.16, 0.36];
  else if (name.includes('magister') || name.includes('arcane') || name.includes('frost') || name.includes('azure')) color = [0.22, 0.40, 0.72];
  else if (name.includes('devout') || name.includes('holy') || name.includes('light') || name.includes('silver')) color = [0.82, 0.78, 0.65];
  else if (name.includes('crimson') || name.includes('blood') || name.includes('fire') || name.includes('scarlet')) color = [0.68, 0.18, 0.16];
  else if (name.includes('emerald') || name.includes('nature') || name.includes('forest')) color = [0.22, 0.54, 0.28];
  else if (rarity >= 4) color = [0.52, 0.24, 0.74];
  else if (rarity === 3) color = [0.18, 0.44, 0.78];
  else if (rarity === 2) color = [0.24, 0.56, 0.26];

  const isRobe = name.includes('robe') || name.includes('vestment') || name.includes('tunic') && slot === 5 && rarity >= 2;
  let weaponPath = null;
  if (slot === 16 || slot === 17 || slot === 18) {
    if (sub.includes('staff') || sub.includes('staves') || name.includes('staff') || name.includes('rod')) {
      weaponPath = 'Item\\ObjectComponents\\Weapon\\Staff_2H_Long_A_01.m2';
    } else if (sub.includes('dagger') || name.includes('dagger') || name.includes('fang')) {
      weaponPath = 'Item\\ObjectComponents\\Weapon\\Dagger_1H_Standard_A_01.m2';
    } else if (sub.includes('wand') || name.includes('wand')) {
      weaponPath = 'Item\\ObjectComponents\\Weapon\\Wand_1H_Standard_A_01.m2';
    } else if (sub.includes('mace') || name.includes('mace')) {
      weaponPath = 'Item\\ObjectComponents\\Weapon\\Mace_1H_Standard_A_01.m2';
    } else if (sub.includes('sword') || name.includes('blade') || name.includes('sword')) {
      weaponPath = 'Item\\ObjectComponents\\Weapon\\Sword_1H_Short_A_01.m2';
    } else if (slot === 17) {
      weaponPath = 'Item\\ObjectComponents\\Weapon\\Orb_1H_Standard_A_01.m2';
    }
  }

  return { slot, label: item.label || `Item ${item.itemId}`, rarity, type, sub, color, isRobe, weaponPath };
}

function main() {
  fs.mkdirSync(path.join(OUT_DIR, 'm2'), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, 'tex'), { recursive: true });

  let skyElfNative;
  try {
    const casc = new WowfCasc();
    for (const fdid of SKY_ELF_CANDIDATES) {
      try {
        const m2Buf = casc.readByFdid(fdid);
        if (!m2Buf) continue;
        const meta = convertMd21ToMd20(m2Buf);
        if (!meta.skinFdids.length) continue;
        const skin0 = casc.readByFdid(meta.skinFdids[0]);
        if (!skin0) continue;
        skyElfNative={...exportNative(casc,fdid,m2Buf,meta.skinFdids[0],skin0),txid:meta.texFdids};
        for (const texFdid of meta.texFdids) {
          if (!texFdid) continue;
          try {
            const tb = casc.readByFdid(texFdid);
            if (tb && tb.length >= 4 && tb.subarray(0, 4).toString('ascii') === 'BLP2') {
              fs.writeFileSync(path.join(OUT_DIR, 'tex', `${texFdid}.blp`), tb);
            }
          } catch {}
        }
        console.log(`Exported native Sky Elf Female (fdid ${fdid}): ${m2Buf.length} bytes, ${skyElfNative.anims.length} animations`);
        // Also export base skin/hair BLPs if present in CASC
        for (const [label, texFdid] of [['skyelf_skin', 1100082], ['skyelf_face', 1100081], ['skyelf_hair', 1100083]]) {
          try {
            const tb = casc.readByFdid(texFdid);
            if (tb && tb.length > 100 && tb.subarray(0, 4).toString('ascii') === 'BLP2') {
              fs.writeFileSync(path.join(OUT_DIR, 'tex', `${label}.blp`), tb);
            }
          } catch {}
        }
        break;
      } catch (error) { console.warn(`Sky Elf candidate ${fdid}: ${error.message}`); }
    }
  } catch (e) {
    console.warn('WowfCasc unavailable:', e.message);
  }

  const tl = JSON.parse(fs.readFileSync(TIMELAPSE_JSON, 'utf8'));
  const itemMeta = new Map();
  for (const m of tl.milestones || []) {
    if (m.itemId && !itemMeta.has(m.itemId)) itemMeta.set(m.itemId, m);
  }

  const gearMap = {};
  for (const g of tl.gearChanges || []) {
    if (!g.itemId || gearMap[g.itemId]) continue;
    const m = itemMeta.get(g.itemId) || {};
    gearMap[g.itemId] = inferGearVisual({ ...m, itemId: g.itemId, slot: g.slot });
  }

  const manifest = { skyElf: !!skyElfNative, skyElfNative, items: gearMap };
  fs.writeFileSync(path.join(OUT_DIR, 'gear-manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Wrote gear-manifest.json (${Object.keys(gearMap).length} items, skyElf=${!!skyElfNative})`);
}

main();
