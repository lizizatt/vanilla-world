import {fromEuler} from './orient.js';
import {wrapAngle} from './math.js';
import {activeBody,activeFramedBody} from './body-shaders.js';
import {parseTimelapse, sampleTimelapse, trackInfo, instanceName, formatPlayed, formatMoney, RARITY_COLORS, computeTrailTiles, firstMovementTime} from './timelapse-data.js';
import {equipmentAt, equipmentKey, geosetsForEquipment, bakeCharacterSkin, assignBatchTextures, batchTexturePath, characterTextureKeys} from './char-bake.js';
import {sampleGround, sampleHeightAt, trailAltitude} from './renderer-timelapse.js';

export const SPEED_PRESETS = [1, 5, 10, 25, 50, 100, 300, 1000, 3000, 6000, 12000];

export function zoomToDistance(zoom) {
  const z = Math.max(0, Math.min(100, Number(zoom) ?? 20));
  if (z <= 0) return 0; // First-person
  if (z === 1) return 4.5; // Close-up portrait
  if (z === 2) return 7.0; // Close 3rd-person
  if (z <= 10) return 7.0 + ((z - 2) / 8) * 38.0; // 7..45 yd (WoW 3rd-person)
  if (z <= 20) return 45 + ((z - 10) / 10) * 855; // 45..900 yd
  return 900 + Math.pow((z - 20) / 80, 2.2) * 24000; // 900..24900 yd
}
const CALLOUT_MILESTONES = new Set(['LevelUp', 'BossKill', 'PlayerDeath', 'ZoneFirstVisit']);
const ITEM_MILESTONES = new Set(['FirstEquippedItem', 'FirstAcquiredItem']);

async function loadSkyElfFiles(native) {
  const read=async (fdid,ext)=>{
    if(!Number.isSafeInteger(fdid)||fdid<=0)throw Error(`Invalid Sky Elf ${ext} file ID`);
    const res=await fetch(`./wowf/m2/${fdid}.${ext}`);
    if(!res.ok)throw Error(`Sky Elf ${ext} unavailable`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const [md21Bytes,skinBytes,skelBytes,parentSkelBytes,animBuffers]=await Promise.all([
    read(native.model,'m2'),read(native.skin,'skin'),
    native.skel&&read(native.skel,'skel'),native.parentSkel&&read(native.parentSkel,'skel'),
    Promise.all((native.anims??[]).map(async ({animId,subAnimId,fdid})=>{
      const bytes=await read(fdid,'anim').catch(()=>null);
      return bytes&&{animId,subAnimId,bytes};
    })),
  ]);
  return {md21Bytes,skinBytes,skelBytes:skelBytes||undefined,parentSkelBytes:parentSkelBytes||undefined,
    animBuffers:animBuffers.filter(Boolean)};
}

function bindSkyElfTextures(asset,textures,eq,gearManifest) {
  const options=gearManifest?.skyElfNative;
  const {skin,hair,eyes}=characterTextureKeys;
  const available=new Map(textures.map(t=>[t.key,t]));
  const find=(part,batch)=>available.get(`wowf\\tex\\skyelf_${part}.blp`)??(batch&&
    available.get(batchTexturePath(batch,options?.txid)?.replaceAll('/','\\').toLowerCase()));
  // Drop additive Void Elf hair-tentacle overlays and unequipped cloak batches on MD21
  asset.batches = asset.batches.filter(b =>
    !(b.blend === 'add' && (b.texType === 7 || b.texType === 0)) && !(b.texType === 2 && !eq[15])
  );
  const assigned=assignBatchTextures(asset.batches,options);
  const partBatch=key=>asset.batches[assigned.findIndex(b=>b.texture===key)];
  const baseSkin=find('skin',partBatch(skin));
  if(partBatch(skin))available.set(skin,{key:skin,width:512,height:512,rgba:bakeCharacterSkin(eq,gearManifest,512,512,baseSkin)});
  if(partBatch(hair)){
    const src=find('hair',partBatch(hair));
    const w=src?.width||256,h=src?.height||256,rgba=new Uint8Array(w*h*4);
    for(let y=0;y<h;y++){
      const v=y/h,root=0.90+0.10*Math.min(1,v*3);
      for(let x=0;x<w;x++){
        const i=(y*w+x)*4;
        const lum=src?.rgba?(0.55+0.45*((src.rgba[i]*0.3+src.rgba[i+1]*0.59+src.rgba[i+2]*0.11)/255)):(0.85+0.15*Math.sin((x/w)*Math.PI*28));
        rgba[i]=Math.min(255,Math.round(228*lum*root));
        rgba[i+1]=Math.min(255,Math.round(192*lum*root));
        rgba[i+2]=Math.min(255,Math.round(118*lum*root));
        rgba[i+3]=255;
      }
    }
    available.set(hair,{key:hair,width:w,height:h,rgba});
  }
  const eyeTexture=find('eyes',partBatch(eyes));
  if(eyeTexture)available.set(eyes,{...eyeTexture,key:eyes});
  asset.batches=assigned.map((batch,i)=>{
    const out={...batch,emissive:false};
    if(out.texture===hair||out.texture===skin)out.alphaCutoff=0;
    if(available.has(out.texture?.replaceAll('/','\\').toLowerCase()))return out;
    const original=asset.batches[i],path=batchTexturePath(original,options?.txid);
    return {...out,texture:available.has(path?.replaceAll('/','\\').toLowerCase())?path:original.texture};
  });
  const used=new Set(asset.batches.map(b=>b.texture?.replaceAll('/','\\').toLowerCase()));
  return {baseSkin,textures:[...available.values()].filter(t=>used.has(t.key))};
}

function projectToScreen(worldPos, renderer) {
  const view = renderer?.view;
  const canvas = renderer?.canvas;
  if (!view || !canvas || !canvas.clientWidth || !canvas.clientHeight) return null;
  let rx = worldPos[0] - view.eye[0];
  let ry = worldPos[1] - view.eye[1];
  let rz = worldPos[2] - view.eye[2];
  const bendK = renderer.planet?.bend ?? 0;
  if (bendK > 0) {
    const R = activeBody().radius;
    const eyeZ = view.eye[2] + (activeBody().centre[1] - activeFramedBody().centre[1]);
    const h = view.eye[1];
    const d2 = rx * rx + rz * rz;
    const drop = (d2 / (2 * R)) * bendK;
    ry -= drop * (1 + h * 0.00001 * Math.cos(Math.min(1.5, eyeZ / R)));
  }
  const z = rx * view.look[0] + ry * view.look[1] + rz * view.look[2];
  if (z <= (view.near ?? 0.1)) return null;
  const x = (rx * view.right[0] + ry * view.right[1] + rz * view.right[2]) / (0.55 * view.aspect * z);
  const y = (rx * view.up[0] + ry * view.up[1] + rz * view.up[2]) / (0.55 * z);
  return {
    x: (x * 0.5 + 0.5) * canvas.clientWidth,
    y: (0.5 - y * 0.5) * canvas.clientHeight,
    z,
  };
}

export function installTimelapse(app) {
  const $ = id => document.getElementById(id);

  const tl = {
    active: false,
    data: null,
    playing: false,
    currentTime: 0,
    speed: 100,
    cameraMode: 'follow', // 'follow' | 'orbital' | 'free'
    lockCamera: false,
    unlockCamera: false,
    syncTime: true,
    deterministicFx: false,
    fxNow: 0,
    trailCutoff: 100, // 100 = Infinity, 0..99 = finite window
    markerCutoff: 100,
    zoom: 20,
    followDist: 900,
    orbitalDist: 24000,
    orbitYaw: 0,
    orbitPitch: -1.2217,
    userOrbitedPitch: false,
    userOrbitedYaw: false,
    smoothTarget: null,
    smoothYaw: 0,
    lastSample: null,
    lastZone: '',
    lastMilestoneCursor: -1,
    callouts: [],
    driftingItems: [],
    deathSkulls: [],
    nextDriftZ: 1,
    levelUpFx: null,
    levelUpModel: null,
    levelUpModelTried: false,
    playerActorMeta: null,
    playerActorTried: false,
    playerPosePending: false,
    playerPoseAt: -1e9,
    playerAnimId: 0,
    gearManifest: null,
    equipped: {},
    lastGearKey: null,
    bakedSkinTexture: null,
    weaponCache: new Map(),
    includeMinorMilestones: false,
    iconCache: new Map(), // key -> {width, height, rgba} | 'pending'
    loadedName: '',
    dragging: false,

    load(json, name = 'Timelapse') {
      const manifest = app.client?.info?.manifest ?? app.renderer?.manifest;
      this.data = parseTimelapse(json, manifest);
      this.loadedName = name;
      this.currentTime = 0;
      this.playing = false;
      this.smoothTarget = null;
      this.lastMilestoneCursor = -1;
      this.callouts = [];
      this.driftingItems = [];
      this.deathSkulls = [];
      this.levelUpFx = null;
      this.lastZone = '';
      if (app.renderer) {
        app.renderer.setTimelapse(this.data);
      }
      this.open();
      // Start at 5:24 PM golden-hour sunlight (2088 / 2880 in SimClock)
      if (app.renderer?.clock) {
        app.renderer.clock.set(2088);
        app.renderer.timeOfDay = 2088;
      }
      this.ensureLevelUpModel();
      this.ensureGearManifest().then(() => this.ensurePlayerActor());
      this.seek(0);
      this.renderTicks();
      this.updateHud();
    },

    async ensureGearManifest() {
      if (this.gearManifest) return this.gearManifest;
      try {
        const res = await fetch('./wowf/gear-manifest.json');
        if (res.ok) this.gearManifest = await res.json();
      } catch {}
      return this.gearManifest;
    },

    async ensurePlayerActor() {
      if (this.playerActorTried || !app.client?.info?.archiveCount || !app.renderer) return;
      this.playerActorTried = true;
      try {
        const eq = equipmentAt(this.data?.gearChanges, this.currentTime);
        const skins = ['HighElfFemaleMage', 'HighElfFemaleHairSkin'];
        const res = await app.client.request('player-actor', {
          path: 'Creature\\HighElf\\HighElfFemale_Mage.m2',
          skins,
        });
        if (!res?.asset || !app.renderer) return;
        let textures = [...(res.textures || [])];
        if(res.md21)({baseSkin:this.baseSkin,textures}=bindSkyElfTextures(res.asset,textures,eq,this.gearManifest));
        else {
          res.asset.batches = res.asset.batches.filter(b =>
            (b.blend === 'opaque' && !b.noDepthWrite) || b.blend === 'alphaKey'
          );
          for (const b of res.asset.batches) b.emissive = false;
        }
        const craft = app.renderer.buildCraft({
          asset: res.asset,
          textures,
          metadata: {
            display: 0,
            scale: 1,
            pose: 'timelapse-player',
            exhausts: [],
            posedAttachment0: {space: 'model-local', pose: 'stand-frame-0', position: [0, 0, 0]},
          },
        }, 0, 'prop:timelapse:player', 200000);
        craft.instance = {id: 'prop:timelapse:player', key: 'prop:timelapse:player', craft: true};
        const oldV = craft.asset.vertices;
        craft.asset.vertices = app.renderer.buffer(res.asset.vertices, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
        oldV?.destroy();
        this.bakedSkinTexture = craft.textures.get('__char_skin__');
        this.lastGearKey = equipmentKey(eq);
        this.equipped = eq;
        this.playerActorMeta = {path: res.path, anims: res.anims, skyElf: !!res.skyElf};
        app.renderer.timelapsePlayer = {craft, pos: [0, 0, 0], yaw: 0, scale: 1, space: 'craft'};
        // Place 5 standing Sky Elf villager/ranger NPC props in Thendal Village (Zephras Isle).
        const villageSpots = [
          [-43998, 4634, 2.4],
          [-44016, 4622, -0.8],
          [-44004, 4617, 0.6],
          [-43992, 4626, 3.1],
          [-44012, 4640, -1.9],
        ];
        const body = activeFramedBody();
        const npcs = [];
        for (let ni = 0; ni < villageSpots.length; ni++) {
          const [nx, nz, nyaw] = villageSpots[ni];
          const ng = sampleGround(app.renderer.heightGrid, nx, nz, body, app.renderer.cameraFloor);
          const nCraft = app.renderer.buildCraft({
            asset: res.asset,
            textures,
            metadata: {display: 0, scale: 1, pose: 'timelapse-npc', exhausts: [], posedAttachment0: {space: 'model-local', pose: 'stand-frame-0', position: [0, 0, 0]}},
          }, 0, `prop:timelapse:znpc:${ni}`, 200000);
          nCraft.instance = {id: `prop:timelapse:znpc:${ni}`, key: `prop:timelapse:znpc:${ni}`, craft: true};
          npcs.push({craft: nCraft, pos: [nx, ng.y, nz], yaw: nyaw, scale: 1, space: 'craft'});
        }
        app.renderer.timelapseZephrasNpcs = npcs;
        this.syncEquippedWeapons(eq);
      } catch { /* optional */ }
    },

    async syncEquippedWeapons(eq) {
      if (!app.renderer || !this.gearManifest?.items) return;
      const slots = [16, 17];
      const props = [];
      for (const slot of slots) {
        const item = this.gearManifest.items[eq[slot]];
        if (!item?.weaponPath) continue;
        let model = this.weaponCache.get(item.weaponPath);
        if (model === undefined) {
          this.weaponCache.set(item.weaponPath, null);
          try {
            model = await app.client.request('prop-model', {path: item.weaponPath});
            this.weaponCache.set(item.weaponPath, model || null);
          } catch { model = null; }
        }
        if (model?.asset) {
          const craft = app.renderer.buildCraft({
            asset: model.asset,
            textures: model.textures || [],
            metadata: {display: 0, scale: 1, pose: 'prop', exhausts: [], posedAttachment0: {space: 'model-local', pose: 'stand-frame-0', position: [0, 0, 0]}},
          }, 0, `prop:timelapse:weapon:${slot}`, 200000);
          craft.instance = {id: `prop:timelapse:weapon:${slot}`, key: `prop:timelapse:weapon:${slot}`, craft: true};
          props.push({craft, slot, pos: [0, 0, 0], yaw: 0, scale: 1, space: 'craft'});
        }
      }
      for (const old of app.renderer.timelapseGearProps || []) app.renderer.destroyCraft?.(old.craft);
      app.renderer.timelapseGearProps = props;
    },

    enterOrbitalOverview() {
      // Center over Azeroth between Kalimdor and Eastern Kingdoms looking down at the globe.
      const yaw = 0, pitch = -1.32;
      const q = fromEuler(yaw, pitch);
      app.flight = [1429, 28000, 6500, yaw, pitch, ...q];
      app.space = undefined;
      app.client?.setReplayMode?.(true);
      this.syncDropzone();
    },

    syncDropzone() {
      const dz = $('tl-dropzone');
      if (dz) dz.hidden = !(this.active && !this.data);
    },

    async ensureLevelUpModel() {
      if (this.levelUpModelTried || !app.client?.info?.archiveCount) return;
      this.levelUpModelTried = true;
      for (const path of ['Spells\\LevelUp\\LevelUp.m2', 'Spells\\SpellLevelUp.m2']) {
        try {
          const m = await app.client.request('prop-model', {path});
          if (m?.asset) { this.levelUpModel = m; return; }
        } catch { /* try next or fall back */ }
      }
    },

    open() {
      this.active = true;
      document.body.dataset.timelapse = 'true';
      app.client?.setReplayMode?.(true);
      app.music?.loadCue?.('levelup');
      const root = $('timelapse-hud');
      if (root) root.hidden = false;
      if (this.data && app.renderer && !app.renderer.timelapseState) {
        app.renderer.setTimelapse(this.data);
      }
      if (!this.data) {
        this.enterOrbitalOverview();
      } else if (!app.flight && app.client?.state?.telemetry) {
        const p = app.client.state.telemetry;
        app.flight = [p[0], Math.max(200, p[1] + 500), p[2], p[3], -0.4];
      }
      this.syncDropzone();
    },

    close() {
      this.active = false;
      this.playing = false;
      delete document.body.dataset.timelapse;
      const root = $('timelapse-hud');
      if (root) root.hidden = true;
      if (app.renderer) {
        app.renderer.setTimelapse(null);
        app.renderer.setProps?.([], 'timelapseProps');
        if (app.renderer.timelapsePlayer) {
          app.renderer.destroyCraft?.(app.renderer.timelapsePlayer.craft);
          app.renderer.timelapsePlayer = undefined;
        }
        for (const np of app.renderer.timelapseZephrasNpcs || []) app.renderer.destroyCraft?.(np.craft);
        app.renderer.timelapseZephrasNpcs = undefined;
        app.renderer.timelapseTimeScale = undefined;
        app.renderer.timelapseCloudScale = undefined;
      }
    },

    play() {
      if (!this.data) return;
      if (this.currentTime >= this.data.totalActive) this.seek(0);
      this.playing = true;
      this.syncPlayButton();
    },

    pause() {
      this.playing = false;
      this.syncPlayButton();
    },

    togglePlay() {
      if (this.playing) this.pause();
      else this.play();
    },

    setSpeed(s) {
      this.speed = Math.max(1, Number(s) || 100);
      const sel = $('tl-speed');
      if (sel && Number(sel.value) !== this.speed) sel.value = String(this.speed);
    },

    setZoom(z) {
      this.zoom = Math.max(0, Math.min(100, Math.round(Number(z) ?? 20)));
      this.followDist = zoomToDistance(this.zoom);
      const el = $('tl-zoom');
      if (el && Number(el.value) !== this.zoom) el.value = String(this.zoom);
      const out = $('tl-zoom-val');
      if (out) out.textContent = this.zoom === 0 ? '1P' : String(this.zoom);
    },

    setPitch(rad) {
      this.orbitPitch = Math.max(-1.48, Math.min(0.6, Number(rad) ?? -1.2217));
      this.userOrbitedPitch = true;
      if (this.lastSample && this.cameraMode !== 'free' && !this.unlockCamera) {
        this.updateCamera(this.lastSample, 1.0);
      }
    },

    now() {
      return this.deterministicFx ? this.fxNow : performance.now();
    },

    setDeterministicFx(enabled) {
      this.deterministicFx = !!enabled;
      this.fxNow = 0;
      this.driftingItems = [];
      this.deathSkulls = [];
      this.levelUpFx = null;
    },

    setLevelUp(lvl, progress = 0.25) {
      const duration = 2200;
      this.levelUpFx = lvl ? {lvl, startedAt: this.now() - (progress ?? 0.25) * duration, duration} : null;
      if (this.lastSample) {
        this.syncRenderer(this.lastSample);
        this.renderCharacterOverlays(this.lastSample);
      }
    },

    onItemIcons(icons) {
      if (!Array.isArray(icons)) return;
      for (const ic of icons) {
        this.iconCache.set(ic.key, ic);
      }
      if (this.active) this.renderCallouts();
    },

    requestIconFor(m) {
      if (!m.itemId && !m.itemType) return null;
      const key = `${m.itemId || 0}:${m.itemType || ''}:${m.itemSubType || ''}`;
      if (!this.iconCache.has(key)) {
        this.iconCache.set(key, 'pending');
        app.client?.itemIcons?.([{key, itemId: m.itemId, itemType: m.itemType, itemSubType: m.itemSubType}]);
      }
      const entry = this.iconCache.get(key);
      return entry && entry !== 'pending' ? entry : null;
    },

    setCameraMode(mode) {
      if (!['follow', 'orbital', 'free'].includes(mode)) return;
      this.cameraMode = mode;
      const sel = $('tl-camera');
      if (sel && sel.value !== mode) sel.value = mode;
    },

    setLockCamera(v) {
      this.lockCamera = !!v;
      const el = $('tl-lock-cam');
      if (el && el.checked !== this.lockCamera) el.checked = this.lockCamera;
    },

    setUnlockCamera(v) {
      this.unlockCamera = !!v;
      const el = $('tl-unlock-cam');
      if (el && el.checked !== this.unlockCamera) el.checked = this.unlockCamera;
    },

    setSyncTime(v) {
      this.syncTime = !!v;
      const el = $('tl-sync-time');
      if (el && el.checked !== this.syncTime) el.checked = this.syncTime;
      if (app.renderer) {
        app.renderer.timelapseTimeScale = this.syncTime ? (this.playing ? this.speed / 60 : 1 / 60) : undefined;
        app.renderer.timelapseCloudScale = this.syncTime ? (this.playing ? Math.min(50, Math.max(1, this.speed / 30)) : 1) : undefined;
      }
    },

    syncSimTime(dt) {
      if (this.deterministicFx && !this.playing) {
        this.fxNow += Math.max(0, dt) * 1000;
      }
      if (!this.syncTime || !app.renderer) return;
      const sunScale = this.playing ? this.speed / 60 : 1 / 60;
      const cloudScale = this.playing ? Math.min(50, Math.max(1, this.speed / 30)) : 1;
      app.renderer.timelapseTimeScale = sunScale;
      app.renderer.timelapseCloudScale = cloudScale;
      if (app.renderer.clock) {
        app.renderer.clock.scale = sunScale;
        app.renderer.clock.step(dt);
        app.renderer.timeOfDay = app.renderer.clock.now();
      }
      if (app.renderer.cloudClock) {
        app.renderer.cloudClock.step(dt, cloudScale);
        app.renderer.cloudTime = app.renderer.cloudClock.time;
      }
    },

    cutoffWindow(sliderVal) {
      const v = Math.max(0, Math.min(100, Number(sliderVal) ?? 100));
      if (v >= 100) return Infinity;
      if (v <= 0) return 0;
      return Math.pow(v / 99, 2.5) * 120000;
    },

    formatCutoff(win) {
      if (!Number.isFinite(win)) return '\u221e';
      if (win <= 0) return '0s';
      if (win < 60) return `${Math.round(win)}s`;
      if (win < 3600) return `${Math.round(win / 60)}m`;
      return `${(win / 3600).toFixed(1)}h`;
    },

    setTrailCutoff(v) {
      this.trailCutoff = Math.max(0, Math.min(100, Number(v) ?? 100));
      const el = $('tl-trail-cutoff');
      if (el && Number(el.value) !== this.trailCutoff) el.value = String(this.trailCutoff);
      const out = $('tl-trail-cutoff-val');
      if (out) out.textContent = this.formatCutoff(this.cutoffWindow(this.trailCutoff));
    },

    setMarkerCutoff(v) {
      this.markerCutoff = Math.max(0, Math.min(100, Number(v) ?? 100));
      const el = $('tl-marker-cutoff');
      if (el && Number(el.value) !== this.markerCutoff) el.value = String(this.markerCutoff);
      const out = $('tl-marker-cutoff-val');
      if (out) out.textContent = this.formatCutoff(this.cutoffWindow(this.markerCutoff));
    },

    precache() {
      if (!this.data) return;
      const manifest = app.client?.info?.manifest ?? app.renderer?.manifest;
      const res = computeTrailTiles(this.data, manifest, 1, this.currentTime);
      const btn = $('tl-precache');
      if (!res.total) {
        if (btn) btn.textContent = 'No tiles';
        return res;
      }
      if (btn) btn.textContent = `Precaching 0/${res.total}`;
      app.client?.precacheTerrain?.(res.tiles);
      return res;
    },

    onPrecacheProgress(data) {
      const btn = $('tl-precache');
      if (!btn || !data) return;
      btn.textContent = data.done ? `Cached ${data.total}` : `Precaching ${data.completed}/${data.total}`;
    },

    seek(t) {
      if (!this.data) return;
      this.currentTime = Math.max(0, Math.min(this.data.totalActive, Number(t) || 0));
      const s = sampleTimelapse(this.data, this.currentTime);
      this.lastSample = s;
      // Reset milestone cursor to match seek position without flooding toasts.
      const ms = this.data.milestones;
      let cursor = -1;
      for (let i = 0; i < ms.length; i++) {
        if (ms[i].activeTime <= this.currentTime) cursor = i;
        else break;
      }
      this.lastMilestoneCursor = cursor;
      for (let i = cursor; i >= 0; i--) {
        if (ms[i].type === 'ZoneFirstVisit' || ms[i].type === 'SubZoneFirstVisit') {
          this.lastZone = ms[i].label;
          break;
        }
      }
      this.syncRenderer(s);
      if (this.cameraMode !== 'free' && !this.unlockCamera) this.updateCamera(s, 1.0);
      this.updateHud();
    },

    step(dt) {
      if (!this.active || !this.data) return;
      if (this.playing) {
        if (this.deterministicFx) this.fxNow += Math.max(0, dt) * 1000;
        const next = this.currentTime + dt * this.speed;
        if (next >= this.data.totalActive) {
          this.currentTime = this.data.totalActive;
          this.playing = false;
          this.syncPlayButton();
        } else {
          this.currentTime = next;
        }
      }

      if (app.renderer) {
        if (this.syncTime) {
          app.renderer.timeLock = undefined;
          app.renderer.timelapseTimeScale = this.playing ? this.speed / 60 : 1 / 60;
          app.renderer.timelapseCloudScale = this.playing ? Math.min(50, Math.max(1, this.speed / 30)) : 1;
        } else {
          app.renderer.timelapseTimeScale = undefined;
          app.renderer.timelapseCloudScale = undefined;
        }
      }

      const s = sampleTimelapse(this.data, this.currentTime);
      this.lastSample = s;
      this.checkMilestones();
      this.syncRenderer(s);
      if (this.cameraMode !== 'free' && !this.unlockCamera) {
        this.updateCamera(s, dt);
      }
      this.updateHud();
    },

    syncRenderer(s) {
      const ts = app.renderer?.timelapseState;
      if (!ts) return;
      ts.currentTime = this.currentTime;
      const tw = this.cutoffWindow(this.trailCutoff);
      const mw = this.cutoffWindow(this.markerCutoff);
      ts.trailMinTime = Number.isFinite(tw) ? Math.max(0, this.currentTime - tw) : 0;
      ts.markerMinTime = Number.isFinite(mw) ? Math.max(0, this.currentTime - mw) : 0;
      ts.visibleSegments = Math.min(ts.pointCount - 1, s.headIndex + 1);
      ts.currentInst = s.inst;
      ts.hideNpcs = this.zoom > 14;
      ts.showHeadBeacon = ts.hideNpcs;
      ts.showMarkers = ts.hideNpcs;
      ts.trailWidthPx = this.zoom <= 4 ? 0 : (ts.hideNpcs ? 4.5 : 2.0);
      if (app.renderer.timelapsePlayer && s.onContinent && !ts.hideNpcs) {
        const body = activeFramedBody();
        const baseG = sampleGround(app.renderer.heightGrid, s.x, s.z, body, app.renderer.cameraFloor);
        const adtFloor = app.renderer.cameraFloor?.(s.x, baseG.y + 12, s.z);
        const exactY = (Number.isFinite(adtFloor) && adtFloor > baseG.y - 100 && (adtFloor > 0.5 || baseG.y <= 1.0)) ? adtFloor : baseG.y;
        app.renderer.timelapsePlayer.pos = [s.x, exactY, s.z];
        app.renderer.timelapsePlayer.yaw = s.yaw;

        // Sync dynamic gear & baked skin texture when gearChanges advance.
        if (this.data.gearChanges?.length) {
          const eq = equipmentAt(this.data.gearChanges, this.currentTime);
          const gKey = equipmentKey(eq);
          if (gKey !== this.lastGearKey) {
            this.lastGearKey = gKey;
            this.equipped = eq;
            if (this.bakedSkinTexture) {
              const rgba = bakeCharacterSkin(eq, this.gearManifest, 512, 512, this.baseSkin);
              app.renderer.device.queue.writeTexture({texture: this.bakedSkinTexture}, rgba, {bytesPerRow: 512 * 4}, [512, 512]);
            }
            void this.syncEquippedWeapons(eq);
          }
        }
        for (const gp of app.renderer.timelapseGearProps || []) {
          const side = gp.slot === 17 ? -0.45 : 0.45;
          const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
          gp.pos = [s.x + c * side, exactY + 0.95, s.z - sn * side];
          gp.yaw = s.yaw;
        }

        // Compute instantaneous character speed (yd/s) to choose Stand/Walk/Run/Swim/Mount.
        const idx = s.headIndex;
        const nextIdx = Math.min(this.data.pointCount - 1, idx + 1);
        const dtSeg = this.data.pActive[nextIdx] - this.data.pActive[idx];
        const moveDist = nextIdx > idx ? Math.hypot(this.data.px[nextIdx] - this.data.px[idx], this.data.pz[nextIdx] - this.data.pz[idx]) : 0;
        const vel = dtSeg > 1e-4 ? moveDist / dtSeg : 0;
        const anims = this.playerActorMeta?.anims || {};
        let animId = 0;
        if (s.track === 4 || s.track === 7) animId = vel > 0.5 && anims.swim > 0 ? 42 : (anims.swimIdle > 0 ? 41 : 0);
        else if (s.track === 2 && anims.mount > 0) animId = 91;
        else if (vel >= 4.5 && anims.run > 0) animId = 5;
        else if (vel > 0.5 && anims.walk > 0) animId = 4;

        const nowMs = this.now();
        const duration=anims[{0:'stand',4:'walk',5:'run',41:'swimIdle',42:'swim',91:'mount'}[animId]];
        if (duration > 0 && !this.playerPosePending && (animId !== this.playerAnimId || nowMs - this.playerPoseAt >= 33)) {
          this.playerPosePending = true;
          const dtSec = this.playerPoseAt ? Math.min(0.25, Math.max(0, (nowMs - this.playerPoseAt) / 1000)) : 0;
          const rate = animId === 5 ? Math.min(1.8, Math.max(0.5, vel / 7.0)) : animId === 4 ? Math.min(1.5, Math.max(0.5, vel / 2.5)) : 1.0;
          this.playerAnimPhase = animId !== this.playerAnimId ? 0 : ((this.playerAnimPhase || 0) + dtSec * rate) % duration;
          this.playerAnimId = animId;
          this.playerPoseAt = nowMs;
          const animTime = this.playerAnimPhase;
          void app.client?.request?.('player-actor-pose', {animId, time: animTime}).then(res => {
            this.playerPosePending = false;
            const buf = app.renderer?.timelapsePlayer?.craft?.asset?.vertices;
            if (res?.vertices && buf && res.vertices.byteLength <= buf.size) {
              app.renderer.device.queue.writeBuffer(buf, 0, res.vertices);
            }
          }).catch(() => { this.playerPosePending = false; });
        }
      }
      if (this.levelUpFx) {
        const p = (this.now() - this.levelUpFx.startedAt) / this.levelUpFx.duration;
        ts.levelUpProgress = p >= 0 && p < 1 ? p : 0;
        if (p >= 1) {
          this.levelUpFx = null;
          app.renderer.setProps?.([], 'timelapseProps');
        } else if (this.levelUpModel && s.onContinent) {
          const body = activeFramedBody();
          const g = sampleGround(app.renderer.heightGrid, s.x, s.z, body, app.renderer.cameraFloor);
          const scale = Math.max(3, this.zoom * 0.55);
          app.renderer.setProps?.([{...this.levelUpModel, pos: [s.x, g.y + trailAltitude(s.track, g.exact), s.z], yaw: p * Math.PI * 2, scale}], 'timelapseProps');
        }
      } else {
        ts.levelUpProgress = 0;
      }
      if (s.onContinent) {
        const info = trackInfo(s.track);
        ts.headPos = [s.x, 0, s.z];
        ts.headColor = info.color;
      } else {
        ts.headPos = undefined;
      }
    },

    updateCamera(s, dt) {
      if (!s.onContinent && !this.smoothTarget) return;
      const body = activeFramedBody();
      const g = s.onContinent ? sampleGround(app.renderer?.heightGrid, s.x, s.z, body, app.renderer?.cameraFloor) : {y: this.smoothTarget?.[1] ?? 0, exact: false};
      const groundY = g.y;
      const target = s.onContinent ? [s.x, groundY + trailAltitude(s.track, g.exact), s.z] : this.smoothTarget;

      if (this.lockCamera || dt >= 1 || !this.smoothTarget) {
        this.smoothTarget = target.slice();
        this.smoothYaw = s.yaw;
      } else {
        const jump = Math.hypot(target[0] - this.smoothTarget[0], target[2] - this.smoothTarget[2]);
        const rate = 24 + Math.min(40, this.speed * 0.03);
        const posBlend = jump > 1500 ? 1 : -Math.expm1(-Math.max(0, dt) * rate);
        for (let i = 0; i < 3; i++) {
          this.smoothTarget[i] += (target[i] - this.smoothTarget[i]) * posBlend;
        }
        const dyaw = wrapAngle(s.yaw - this.smoothYaw);
        this.smoothYaw = wrapAngle(this.smoothYaw + dyaw * posBlend * 0.5);
      }

      const dist = this.cameraMode === 'orbital' ? this.orbitalDist : this.followDist;
      let basePitch = this.orbitPitch;
      if (this.cameraMode !== 'orbital' && !this.userOrbitedPitch && this.zoom < 14) {
        const targetClosePitch = -0.24;
        const t = Math.max(0, Math.min(1, (this.zoom - 2.5) / 11.5));
        basePitch = targetClosePitch + (this.orbitPitch - targetClosePitch) * t;
      }
      const pitch = this.cameraMode === 'orbital'
        ? Math.max(-1.48, Math.min(-0.35, this.orbitPitch - 0.35))
        : Math.max(-1.48, Math.min(0.6, basePitch));
      // Front-facing intro at zoom <= 8 when user hasn't orbited yaw, blending smoothly to orbitYaw (north-up).
      let yaw = this.orbitYaw;
      if (this.cameraMode !== 'orbital' && !this.userOrbitedYaw && this.zoom <= 8) {
        const frontYaw = wrapAngle(this.smoothYaw + 0.35);
        const t = this.zoom <= 2.5 ? 0 : (this.zoom - 2.5) / 5.5;
        yaw = wrapAngle(frontYaw + wrapAngle(this.orbitYaw - frontYaw) * t);
      }

      if (this.cameraMode !== 'orbital' && dist <= 0) {
        // First-person ground-level view
        const eyeY = groundY + 2.2;
        const lookYaw = this.orbitYaw;
        const lookPitch = Math.max(-1.2, Math.min(0.8, this.orbitPitch + 0.45));
        const q = fromEuler(lookYaw, lookPitch);
        app.flight = [this.smoothTarget[0], eyeY, this.smoothTarget[2], lookYaw, lookPitch, ...q];
        app.space = undefined;
        return;
      }

      // Position camera behind/above smoothTarget along (yaw, pitch).
      const horiz = Math.cos(pitch) * dist;
      const eyeBaseY = this.zoom <= 10 && this.cameraMode !== 'orbital' ? groundY + (this.zoom <= 4 ? 1.4 : 2.0) : this.smoothTarget[1];
      const camX = this.smoothTarget[0] + Math.sin(yaw) * horiz;
      const camZ = this.smoothTarget[2] + Math.cos(yaw) * horiz;
      let maxRayGround = groundY;
      if (this.cameraMode !== 'orbital' && s.onContinent) {
        for (const f of [0.35, 0.7, 1.0]) {
          const rx = this.smoothTarget[0] + (camX - this.smoothTarget[0]) * f;
          const rz = this.smoothTarget[2] + (camZ - this.smoothTarget[2]) * f;
          const rg = sampleGround(app.renderer?.heightGrid, rx, rz, body, app.renderer?.cameraFloor);
          if (rg.y > maxRayGround) maxRayGround = rg.y;
        }
      }
      const camY = Math.max(maxRayGround + 2.8, eyeBaseY - Math.sin(pitch) * dist);

      const lookAtY = this.zoom <= 10 && this.cameraMode !== 'orbital' ? groundY + (this.zoom <= 4 ? 1.4 : 2.0) : this.smoothTarget[1];
      const lookYaw = Math.atan2(-(this.smoothTarget[0] - camX), -(this.smoothTarget[2] - camZ));
      const lookPitch = Math.atan2(lookAtY - camY, Math.hypot(this.smoothTarget[0] - camX, this.smoothTarget[2] - camZ));
      const q = fromEuler(lookYaw, lookPitch);
      app.flight = [camX, camY, camZ, lookYaw, lookPitch, ...q];
      app.space = undefined;
    },

    checkMilestones() {
      const ms = this.data.milestones;
      const now = this.now();
      let tickItem = null;
      while (this.lastMilestoneCursor + 1 < ms.length && ms[this.lastMilestoneCursor + 1].activeTime <= this.currentTime) {
        this.lastMilestoneCursor++;
        const m = ms[this.lastMilestoneCursor];
        if (m.type === 'ZoneFirstVisit' || m.type === 'SubZoneFirstVisit') {
          this.lastZone = m.label;
          this.driftingItems.push({
            id: m.index,
            type: m.type,
            label: `Discovered ${m.label}`,
            textColor: '#7af0a3',
            isTextOnly: true,
            startedAt: now,
            duration: 2800,
            zIndex: this.nextDriftZ++,
          });
          if (this.driftingItems.length > 8) this.driftingItems.shift();
          continue;
        }
        if (m.type === 'BossKill') {
          this.driftingItems.push({
            id: m.index,
            type: m.type,
            label: `${m.label} defeated`,
            textColor: '#ff7b7b',
            isTextOnly: true,
            startedAt: now,
            duration: 3000,
            zIndex: this.nextDriftZ++,
          });
          if (this.driftingItems.length > 8) this.driftingItems.shift();
          continue;
        }
        // Last-wins per tick for loot/item icons, then spawns as a drifting/overlapping icon.
        if (ITEM_MILESTONES.has(m.type)) {
          const iconKey = (m.itemId || m.itemType) ? `${m.itemId || 0}:${m.itemType || ''}:${m.itemSubType || ''}` : null;
          if (iconKey) this.requestIconFor(m);
          tickItem = {
            id: m.index,
            type: m.type,
            label: m.label,
            rarity: m.rarity,
            iconKey,
            startedAt: now,
            duration: 2600,
            zIndex: this.nextDriftZ++,
          };
          continue;
        }
        if (m.type === 'PlayerDeath' && m.onContinent) {
          this.deathSkulls.push({
            id: m.index,
            x: m.x,
            z: m.z,
            startedAt: now,
            duration: 3500,
          });
          if (this.deathSkulls.length > 8) this.deathSkulls.shift();
        }
        if (m.type === 'Screenshot' && m.img) {
          this.driftingItems.push({
            id: m.index,
            type: m.type,
            label: m.label || 'Screenshot',
            img: m.img,
            isPhoto: true,
            textColor: '#ffd36a',
            startedAt: now,
            duration: 7800,
            zIndex: this.nextDriftZ++,
          });
          if (this.driftingItems.length > 10) this.driftingItems.shift();
          continue;
        }
        if (m.type === 'LevelUp') {
          this.levelUpFx = {lvl: m.lvl, startedAt: now, duration: 2200};
          if (this.playing) app.music?.playCue?.('levelup', 0.40);
        }
      }
      if (tickItem) {
        this.driftingItems.push(tickItem);
        if (this.driftingItems.length > 8) this.driftingItems.shift();
      }
      this.driftingItems = this.driftingItems.filter(d => now - d.startedAt < d.duration);
      this.deathSkulls = this.deathSkulls.filter(sk => now - sk.startedAt < sk.duration);
    },

    openPhotoModal(photo) {
      const modal = $('tl-photo-modal');
      if (!modal || !photo?.img) return;
      const img = $('tl-photo-modal-img');
      if (img) img.setAttribute('src', photo.img);
      const lbl = $('tl-photo-modal-label');
      if (lbl) lbl.textContent = photo.label || '';
      if (!modal.open) modal.showModal();
    },

    photoStats() {
      const ts = app.renderer?.timelapseState;
      return {
        photoCount: ts?.photoCount ?? 0,
        photoLoadedCount: ts?.photoLoadedCount ?? 0,
        pipelineReady: !!app.renderer?.timelapsePhotoPipeline,
        atlasReady: !!app.renderer?.timelapsePhotoAtlas,
      };
    },

    syncPlayButton() {
      const btn = $('tl-play');
      if (btn) btn.textContent = this.playing ? 'Pause' : 'Play';
    },

    renderTicks() {
      const container = $('tl-ticks');
      if (!container || !this.data) return;
      container.innerHTML = '';
      const total = Math.max(1, this.data.totalActive);
      for (const l of this.data.levels) {
        if (l.lvl % 10 !== 0 && l.lvl !== 2 && l.lvl !== 40) continue;
        const tick = document.createElement('span');
        tick.className = 'tl-tick';
        tick.style.left = `${(l.activeTime / total) * 100}%`;
        tick.title = `Level ${l.lvl}`;
        tick.textContent = String(l.lvl);
        container.appendChild(tick);
      }
    },

    updateHud() {
      if (!this.data || !this.lastSample) return;
      const s = this.lastSample;
      const elChar = $('tl-char');
      if (elChar) elChar.textContent = this.data.meta?.character || this.loadedName;
      const elLvl = $('tl-level');
      if (elLvl) elLvl.textContent = `Lv ${s.level}`;
      const elZone = $('tl-zone');
      if (elZone) {
        const inst = instanceName(s.inst);
        elZone.textContent = s.onContinent ? (this.lastZone ? `${inst} · ${this.lastZone}` : inst) : `${inst} (instance)`;
      }
      const elMode = $('tl-mode');
      if (elMode) {
        const info = trackInfo(s.track);
        elMode.textContent = info.name;
        elMode.style.setProperty('--tl-mode-color', info.hex);
      }
      const elPlayed = $('tl-played');
      if (elPlayed) elPlayed.textContent = `/played ${formatPlayed(s.played)}`;
      const elMoney = $('tl-money');
      if (elMoney) elMoney.textContent = formatMoney(s.money);
      const elDist = $('tl-dist');
      if (elDist) elDist.textContent = `${(s.distanceYd / 1093.61).toFixed(1)} km`;
      const elScrub = $('tl-scrub');
      if (elScrub && document.activeElement !== elScrub) {
        elScrub.value = String(Math.round(s.progress * 1000));
      }
      this.renderCharacterOverlays(s);
    },

    renderCharacterOverlays(s) {
      const driftWrap = $('tl-drifting-items');
      const skullWrap = $('tl-death-skulls');
      const lvlEl = $('tl-char-lvlup');
      if (!app.renderer?.view) {
        if (driftWrap) driftWrap.innerHTML = '';
        if (skullWrap) skullWrap.innerHTML = '';
        if (lvlEl) lvlEl.hidden = true;
        return;
      }
      const body = activeFramedBody();
      const now = this.now();
      const w = app.renderer.canvas?.clientWidth || 1280;
      const h = app.renderer.canvas?.clientHeight || 720;
      const uiScale = Math.max(1, Math.min(w / 406, h / 720));

      if (skullWrap) {
        skullWrap.innerHTML = '';
        for (const sk of this.deathSkulls) {
          const p = (now - sk.startedAt) / sk.duration;
          if (p < 0 || p >= 1) continue;
          const gy = sampleHeightAt(app.renderer.heightGrid, sk.x, sk.z, body, app.renderer.cameraFloor);
          const sp = projectToScreen([sk.x, gy + 18, sk.z], app.renderer);
          if (!sp) continue;
          const el = document.createElement('div');
          el.className = 'tl-death-skull';
          el.textContent = '\u{1F480}';
          el.style.left = `${sp.x.toFixed(1)}px`;
          el.style.top = `${(sp.y - p * 28 * uiScale).toFixed(1)}px`;
          el.style.transform = `translate(-50%, -100%) scale(${uiScale.toFixed(3)})`;
          el.style.opacity = String(Math.max(0, 1 - p * p));
          skullWrap.appendChild(el);
        }
      }

      if (!s.onContinent) {
        if (driftWrap) driftWrap.innerHTML = '';
        if (lvlEl) lvlEl.hidden = true;
        return;
      }

      const g = sampleGround(app.renderer.heightGrid, s.x, s.z, body, app.renderer.cameraFloor);
      const worldY = g.y + trailAltitude(s.track, g.exact);
      const screen = projectToScreen([s.x, worldY, s.z], app.renderer);
      if (!screen) {
        if (driftWrap) driftWrap.innerHTML = '';
        if (lvlEl) lvlEl.hidden = true;
        return;
      }

      if (driftWrap) {
        driftWrap.innerHTML = '';
        for (const d of this.driftingItems) {
          const p = (now - d.startedAt) / d.duration;
          if (p < 0 || p >= 1) continue;
          const el = document.createElement('div');
          el.className = d.isPhoto ? 'tl-drift-item tl-drift-photo' : 'tl-drift-item';
          const px = d.isPhoto ? Math.max(72 * uiScale, Math.min(w - 72 * uiScale, screen.x + 105 * uiScale)) : screen.x;
          el.style.left = `${px.toFixed(1)}px`;
          el.style.top = `${(screen.y - 12 * uiScale - p * (d.isPhoto ? 42 : 54) * uiScale).toFixed(1)}px`;
          el.style.transform = `translate(-50%, -50%) scale(${uiScale.toFixed(3)})`;
          el.style.opacity = String(Math.max(0, 1 - p * p));
          el.style.zIndex = String(26 + d.zIndex);

          const textColor = d.textColor || RARITY_COLORS[d.rarity ?? 1] || '#ffffff';
          if (d.isPhoto) {
            const img = document.createElement('img');
            img.src = d.img;
            img.alt = d.label;
            el.appendChild(img);
            el.addEventListener('click', ev => { ev.stopPropagation(); this.openPhotoModal(d); });
          } else if (!d.isTextOnly) {
            const canvas = document.createElement('canvas');
            canvas.width = 34;
            canvas.height = 34;
            canvas.style.borderColor = textColor;
            const ctx = canvas.getContext('2d');
            const icon = d.iconKey ? this.iconCache.get(d.iconKey) : null;
            if (icon && icon !== 'pending' && icon.rgba) {
              const img = new ImageData(new Uint8ClampedArray(icon.rgba), icon.width, icon.height);
              const tmp = document.createElement('canvas');
              tmp.width = icon.width;
              tmp.height = icon.height;
              tmp.getContext('2d').putImageData(img, 0, 0);
              ctx.drawImage(tmp, 0, 0, 34, 34);
            } else {
              ctx.fillStyle = '#18130d';
              ctx.fillRect(0, 0, 34, 34);
              ctx.fillStyle = textColor;
              ctx.font = 'bold 15px Georgia, serif';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText((d.label || '?')[0].toUpperCase(), 17, 18);
            }
            el.appendChild(canvas);
          }
          const lbl = document.createElement('span');
          lbl.textContent = d.label;
          lbl.style.color = textColor;
          if (d.isTextOnly) lbl.style.fontWeight = '700';
          el.appendChild(lbl);
          driftWrap.appendChild(el);
        }
      }

      if (lvlEl) {
        if (!this.levelUpFx) {
          lvlEl.hidden = true;
        } else {
          const p = (now - this.levelUpFx.startedAt) / this.levelUpFx.duration;
          if (p < 0 || p >= 1) {
            lvlEl.hidden = true;
          } else {
            lvlEl.hidden = false;
            lvlEl.style.left = `${screen.x.toFixed(1)}px`;
            lvlEl.style.top = `${screen.y.toFixed(1)}px`;
            const zoomBoost = this.cameraMode === 'orbital' ? 1.5 : Math.max(0.85, Math.min(2.0, 0.9 + (this.zoom / 20) * 0.35));
            const pulseScale = (0.7 + p * 1.1) * zoomBoost;
            lvlEl.style.opacity = String(Math.max(0, 1 - p * p));
            lvlEl.style.transform = `translate(-50%, -50%) scale(${pulseScale.toFixed(3)})`;
            const txt = $('tl-char-lvlup-text');
            if (txt) txt.textContent = `LEVEL UP! Lv ${this.levelUpFx.lvl}`;
          }
        }
      }
    },

    renderCallouts() {
      const elCallouts = $('tl-callouts');
      if (!elCallouts) return;
      elCallouts.innerHTML = '';
      for (const c of this.callouts) {
        const div = document.createElement('div');
        div.className = `tl-callout tl-type-${c.type}`;
        if (c.iconKey) {
          const canvas = document.createElement('canvas');
          canvas.className = 'tl-icon';
          canvas.width = 28;
          canvas.height = 28;
          const rarityColor = RARITY_COLORS[c.rarity ?? 1] || '#ffffff';
          canvas.style.borderColor = rarityColor;
          const ctx = canvas.getContext('2d');
          const icon = this.iconCache.get(c.iconKey);
          if (icon && icon !== 'pending' && icon.rgba) {
            const img = new ImageData(new Uint8ClampedArray(icon.rgba), icon.width, icon.height);
            const tmp = document.createElement('canvas');
            tmp.width = icon.width;
            tmp.height = icon.height;
            tmp.getContext('2d').putImageData(img, 0, 0);
            ctx.drawImage(tmp, 0, 0, 28, 28);
          } else {
            ctx.fillStyle = '#18130d';
            ctx.fillRect(0, 0, 28, 28);
            ctx.fillStyle = rarityColor;
            ctx.font = 'bold 14px Georgia, serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText((c.label || '?')[0].toUpperCase(), 14, 15);
          }
          div.appendChild(canvas);
        }
        const tag = document.createElement('strong');
        tag.textContent = c.type === 'LevelUp' ? 'LEVEL UP'
          : c.type === 'BossKill' ? 'BOSS'
          : c.type === 'PlayerDeath' ? 'DEATH'
          : c.type === 'ZoneFirstVisit' ? 'DISCOVERED'
          : c.type === 'FirstEquippedItem' ? 'EQUIPPED'
          : c.type === 'FirstAcquiredItem' ? 'LOOT'
          : c.type;
        const text = document.createElement('span');
        text.textContent = c.label;
        if (c.rarity !== undefined) text.style.color = RARITY_COLORS[c.rarity] || '#ffffff';
        div.appendChild(tag);
        div.appendChild(text);
        elCallouts.appendChild(div);
      }
    },

    snapshot() {
      return {
        active: this.active,
        playing: this.playing,
        currentTime: this.currentTime,
        totalActive: this.data?.totalActive ?? 0,
        speed: this.speed,
        zoom: this.zoom,
        lockCamera: this.lockCamera,
        unlockCamera: this.unlockCamera,
        syncTime: this.syncTime,
        trailCutoff: this.trailCutoff,
        markerCutoff: this.markerCutoff,
        cameraMode: this.cameraMode,
        driftingItems: this.driftingItems,
        deathSkulls: this.deathSkulls,
        levelUpFx: this.levelUpFx,
        sample: this.lastSample,
      };
    },
  };

  app.timelapse = tl;

  // Bind UI controls once DOM is ready.
  const bind = () => {
    $('tl-play')?.addEventListener('click', () => tl.togglePlay());
    $('tl-close')?.addEventListener('click', () => tl.close());
    $('tl-load')?.addEventListener('click', () => $('tl-file')?.click());
    $('tl-drop-btn')?.addEventListener('click', () => $('tl-file')?.click());
    $('tl-photo-modal-close')?.addEventListener('click', () => $('tl-photo-modal')?.close());
    app.canvas.addEventListener('click', e => {
      if (!tl.active || !app.renderer?.timelapseState?.photoMilestones?.length) return;
      const ts = app.renderer.timelapseState;
      const rect = app.canvas.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      const body = activeFramedBody();
      let best = null, bestD = 36;
      for (const m of ts.photoMilestones) {
        if (m.activeTime > tl.currentTime || m.activeTime < (ts.markerMinTime ?? 0)) continue;
        const gy = sampleHeightAt(app.renderer.heightGrid, m.x, m.z, body, app.renderer.cameraFloor);
        const sp = projectToScreen([m.x, gy + 12, m.z], app.renderer);
        if (!sp) continue;
        const d = Math.hypot(sp.x - cx, sp.y - cy);
        if (d < bestD) { bestD = d; best = m; }
      }
      if (best) tl.openPhotoModal(best);
    });

    const dz = $('tl-dropzone');
    const handleDropFile = async file => {
      if (!file) return;
      const text = await file.text();
      tl.load(JSON.parse(text), file.name);
    };
    window.addEventListener('dragover', e => {
      if (!tl.active) return;
      e.preventDefault();
      dz?.classList.add('tl-drag');
    });
    window.addEventListener('dragleave', () => dz?.classList.remove('tl-drag'));
    window.addEventListener('drop', e => {
      if (!tl.active) return;
      e.preventDefault();
      dz?.classList.remove('tl-drag');
      const file = e.dataTransfer?.files?.[0];
      if (file) void handleDropFile(file);
    });
    $('tl-speed')?.addEventListener('change', e => tl.setSpeed(e.target.value));
    $('tl-zoom')?.addEventListener('input', e => tl.setZoom(e.target.value));
    $('tl-camera')?.addEventListener('change', e => tl.setCameraMode(e.target.value));
    $('tl-north')?.addEventListener('click', () => { tl.orbitYaw = 0; tl.orbitPitch = -1.2217; tl.userOrbitedPitch = false; tl.userOrbitedYaw = false; });
    $('tl-lock-cam')?.addEventListener('change', e => tl.setLockCamera(e.target.checked));
    $('tl-unlock-cam')?.addEventListener('change', e => tl.setUnlockCamera(e.target.checked));
    $('tl-sync-time')?.addEventListener('change', e => tl.setSyncTime(e.target.checked));
    $('tl-trail-cutoff')?.addEventListener('input', e => tl.setTrailCutoff(e.target.value));
    $('tl-marker-cutoff')?.addEventListener('input', e => tl.setMarkerCutoff(e.target.value));
    $('tl-precache')?.addEventListener('click', () => tl.precache());
    $('tl-scrub')?.addEventListener('input', e => {
      if (!tl.data) return;
      tl.seek((Number(e.target.value) / 1000) * tl.data.totalActive);
    });
    $('tl-file')?.addEventListener('change', async e => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      tl.load(JSON.parse(text), file.name);
    });
    $('menu-timelapse')?.addEventListener('click', () => {
      app.raceMenu?.close();
      if (tl.data) tl.open();
      else $('tl-file')?.click();
    });

    // Orbit / zoom in timelapse mode on the main canvas.
    app.canvas.addEventListener('pointerdown', () => {
      if (!tl.active || tl.cameraMode === 'free' || tl.unlockCamera) return;
      tl.dragging = true;
    });
    window.addEventListener('pointerup', () => { tl.dragging = false; });
    window.addEventListener('pointermove', e => {
      if (!tl.active || !tl.dragging || tl.cameraMode === 'free' || tl.unlockCamera) return;
      if (Math.abs(e.movementX) > 0) {
        tl.orbitYaw = wrapAngle(tl.orbitYaw - e.movementX * 0.005);
        tl.userOrbitedYaw = true;
      }
      if (Math.abs(e.movementY) > 0) {
        tl.orbitPitch = Math.max(-1.45, Math.min(0.6, tl.orbitPitch - e.movementY * 0.005));
        tl.userOrbitedPitch = true;
      }
    });
    app.canvas.addEventListener('wheel', e => {
      if (!tl.active) return;
      e.preventDefault();
      if (tl.unlockCamera || tl.cameraMode === 'free') {
        if (!app.flight) return;
        const step = Math.max(40, Math.abs(app.flight[1]) * 0.15) * (e.deltaY > 0 ? -1 : 1);
        const yaw = app.flight[3], pitch = app.flight[4];
        const look = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
        app.flight[0] += look[0] * step;
        app.flight[1] = Math.max(10, Math.min(65000, app.flight[1] + look[1] * step));
        app.flight[2] += look[2] * step;
        return;
      }
      const factor = Math.exp(e.deltaY * 0.0012);
      if (tl.cameraMode === 'orbital') tl.orbitalDist = Math.max(3000, Math.min(55000, tl.orbitalDist * factor));
      else {
        const step = e.deltaY > 0 ? Math.max(1, Math.round(tl.zoom * (factor - 1))) : Math.min(-1, Math.round(tl.zoom * (factor - 1)));
        tl.setZoom(Math.max(0, Math.min(100, tl.zoom + step)));
      }
    }, {passive: false});
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  return tl;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}
