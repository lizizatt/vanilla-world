import * as wasmTypes from './pkg/flats_racer_web.js';
import {loadProp,loadPropTexture,loadCraftModel} from './craft-stream.js';
import {validateView} from './world-view.js';
import {MusicService} from './music.js';
import {SkyService} from './sky.js';
import {WorldMapService} from './worldmap.js';
import {HudArtService} from './hud-art.js';
import {UiArtService} from './ui-art.js';
import {ItemIconService} from './item-icons.js';
import {wowfUrlForPath} from './wowf-source.js';
import {ready,source,world,manifest,timings,postFrameVisuals,openWorld,runFrame,restoreWorld,resetWorld,retryWorld,precacheTerrain,setReplayMode,
  requireWorld,setPopulation,setActorsOn,setCreatureCollisionOn,setWavesOn,waveMask,shoreRows,setMemoryBudget,stopLoadingArt,farAck,farReject,snapshot,settleAfterAction,rebindRenderer,
  finishFrame,scheduleTerrainMaterials,sceneFault} from './world-engine.js';
import {formatError,focusRegionOf,validateHop,validateSampleTime,validateParkedPose,validateTuning,validateMd21Actor} from './world-worker-logic.js';
import {pod} from './world-engine.js';
import {validatePodControl} from './pod-attitude.js';

let music,sky,worldMap,hudArt,uiArt,itemIcons,playerActor;

const legacyPlayerPaths=[
  'Creature\\HighElf\\HighElfFemale_Mage.m2',
  'Character\\NightElf\\Female\\NightElfFemale.m2',
  'Character\\Human\\Female\\HumanFemale.m2',
];
async function loadPlayerActor(message) {
  const native=validateMd21Actor(message);
  const skins=Array.isArray(message.skins)?JSON.stringify(message.skins):'[]';
  const geosets=Array.isArray(message.geosets)?JSON.stringify(message.geosets):null;
  const read=path=>source.read(path,{background:false});
  const candidates=native?[[String(message.path??'wowf\\m2\\skyelf_female.m2'),native],
    ...legacyPlayerPaths.map(path=>[path,null])]:
    (message.path?[String(message.path)]:legacyPlayerPaths).map(path=>[path,null]);
  for(const [path,files] of candidates){
    let model,actor;
    try{
      const bytes=files?.md21Bytes??await read(path);
      model=files?wasmTypes.SceneModel.m2_with_skin(bytes,files.skinBytes,path,skins,geosets):
        wasmTypes.SceneModel.m2(bytes,path,skins,native?null:geosets);
      const {batches,bounds}=JSON.parse(model.metadata());
      const asset={vertices:model.vertices(),indices:model.indices(),batches};
      try{
        actor=files?wasmTypes.SceneActor.create_md21(bytes,files.skinBytes,files.skelBytes,files.animBuffers,path,skins,geosets):
          wasmTypes.SceneActor.create(bytes,path,skins,native?null:geosets);
        if(actor.vertex_count()*12!==asset.vertices.length)throw Error('Actor geometry does not match its rig');
        asset.vertices=actor.pose(0,0);
      }catch(error){
        actor?.free();actor=null;
        if(files)throw error;
      }
      const anims={};
      for(const [name,id] of Object.entries({stand:0,walk:4,run:5,swimIdle:41,swim:42,mount:91}))
        anims[name]=actor?.duration(id)??0;
      const keys=new Set(batches.map(b=>b.texture?.replaceAll('/','\\').toLowerCase()).filter(Boolean));
      if(files){
        for(const {texFdid} of batches)if(texFdid)keys.add(`wowf\\tex\\${texFdid}.blp`);
        for(const part of ['skin','hair','eyes'])keys.add(`wowf\\tex\\skyelf_${part}.blp`);
      }
      const textures=[];
      for(const key of keys){
        try{
          const url=files&&wowfUrlForPath(key);
          let bytes;
          if(url){
            const res=await fetch(url);
            if(!res.ok)continue;
            bytes=new Uint8Array(await res.arrayBuffer());
          }else bytes=await read(key);
          const tex=new wasmTypes.SceneTexture(bytes);
          try{textures.push({key,...JSON.parse(tex.metadata()),rgba:tex.rgba()});}finally{tex.free();}
        }catch{}
      }
      playerActor?.actor?.free();
      playerActor={actor,path};
      return {path,asset,textures,bounds,anims,skyElf:!!files||path.includes('skyelf_female'),md21:!!files};
    }catch{actor?.free();}
    finally{model?.free();}
  }
  return null;
}

// Messages that must never wait behind the serialized world queue; returns true when consumed.
export function routeImmediate(data) {
  if(data.action==='stop-loading-art'){stopLoadingArt();return true;}
  if(data.action==='animate'){setActorsOn(data.on!==false);return true;}
  if(data.action==='creature-collision'){setCreatureCollisionOn(data.on!==false);return true;}
  if(data.action==='waves'){setWavesOn(data.on!==false);return true;}
  if(data.action==='budget'){setMemoryBudget(data.bytes,data.gpu);return true;}
  if(data.action==='music'){
    if(!source)return true;
    const owner=source;
    if(music?.source!==owner)music=new MusicService(owner,data=>postMessage(data));
    void music.request(data,()=>source!==owner);
    return true;
  }
  if(data.action==='sky'){
    if(!source)return true;
    const owner=source;
    if(sky?.source!==owner)sky=new SkyService(owner,(data,transfers)=>postMessage(data,transfers),wasmTypes);
    void sky.request(()=>source!==owner);
    return true;
  }
  if(data.action==='worldmap'){
    if(!source||!Array.isArray(data.names))return true;
    const owner=source;
    if(worldMap?.source!==owner)worldMap=new WorldMapService(owner,(data,transfers)=>postMessage(data,transfers),wasmTypes);
    void worldMap.request(data.names.filter(n=>typeof n==='string'),()=>source!==owner);
    return true;
  }
  if(data.action==='hud-art'){
    if(!source)return true;
    const owner=source;
    if(hudArt?.source!==owner)hudArt=new HudArtService(owner,(data,transfers)=>postMessage(data,transfers),wasmTypes);
    void hudArt.request(()=>source!==owner);
    return true;
  }
  if(data.action==='ui-art'){
    if(!source)return true;
    const owner=source;
    if(uiArt?.source!==owner)uiArt=new UiArtService(owner,(data,transfers)=>postMessage(data,transfers),wasmTypes);
    void uiArt.request(()=>source!==owner);
    return true;
  }
  if(data.action==='item-icons'){
    if(!source||!Array.isArray(data.items))return true;
    const owner=source;
    if(itemIcons?.source!==owner)itemIcons=new ItemIconService(owner,(data,transfers)=>postMessage(data,transfers),wasmTypes);
    void itemIcons.request(data.items,()=>source!==owner);
    return true;
  }
  if(data.action==='precache-terrain'){
    void precacheTerrain(data.tiles);
    return true;
  }
  if(data.action==='replay-mode'){
    setReplayMode(data.enabled!==false);
    return true;
  }
  if(data.action==='far-ack'){farAck(data.token,data.producer);return true;}
  if(data.action==='far-reject'){farReject(data.token,data.producer);return true;}
  return false;
}
export async function handle(message) {
  await ready;
  if(message.action==='prop-texture')return loadPropTexture(source,wasmTypes,String(message.path));
  if(message.action==='craft-model')return loadCraftModel(source,wasmTypes,message.display);
  if(message.action==='prop-model')return loadProp(source,wasmTypes,String(message.path));
  if(message.action==='open')return openWorld(message);
  requireWorld();
  if(message.action==='zone-music'){
    const x=Number(message.x)||0,z=Number(message.z)||0,night=!!message.night;
    const fReg=focusRegionOf(manifest,[x,0,z]);
    const area=manifest?.regions?.[fReg]?.map==='Zephras'?141:(world.area_at?world.area_at(x,z):world.area())||14;
    if(!music||music.source!==source)music=new MusicService(source,()=>{});
    const catalog=await music.load(()=>false);
    const set=catalog.set(area),{silence,paths}=catalog.tracks(set,night);
    if(!paths.length)return {area,set,silence,path:null,bytes:[]};
    const path=paths[Math.floor(Math.random()*paths.length)];
    const bytes=await source.read(path,{background:false});
    return {area,set,silence,path,bytes:Array.from(bytes)};
  }
  if(message.action==='levelup-sound'){
    for(const p of ['Sound\\Interface\\LevelUp.wav','Sound\\Interface\\LevelUp2.wav']){
      try{
        const bytes=await source.read(p,{background:false});
        if(bytes?.byteLength)return Array.from(bytes);
      }catch{}
    }
    return [];
  }
  if(message.action==='player-actor')return loadPlayerActor(message);
  if(message.action==='player-actor-pose'){
    if(!playerActor?.actor)return null;
    const animId=Number(message.animId)||0,t=Number(message.time)||0;
    const verts=playerActor.actor.pose(animId,t);
    return {vertices:verts};
  }
  if(message.action==='wave-mask')return waveMask(message.center,message.rowStart,message.rowCount);
  if(message.action==='shore-rows')return shoreRows(message.center,message.rowStart,message.rowCount);
  if(message.action==='launch-objects'){pod.setObjects(message.objects);return true;}
  if(message.action==='pod-adopt'){pod.adopt(message.pod,world);return snapshot();}
  if(message.action==='pod-release'){pod.journey=null;pod.remaining=0;pod.hold=0;return snapshot();}
  if(message.action==='frame') {
    validatePodControl(message.podControl);
    validateHop(message.hop);
    validateSampleTime(message.sampleTime);
    if(message.pitch!==undefined&&!Number.isFinite(message.pitch))throw new Error('Pitch must be finite');
    if(message.simTime!==undefined&&!Number.isFinite(message.simTime))throw new Error('Pod time must be finite');
    if(message.podEnabled!==undefined&&typeof message.podEnabled!=='boolean')throw new Error('Invalid pod mode');
    if(message.view!==undefined)validateView(message.view);
    await runFrame(message);
  } else if(message.action==='restore') {
    validateParkedPose(message.pose);
    await restoreWorld(message);
  } else if(message.action==='reset') {
    await resetWorld();
  } else if(message.action==='rebind') {
    postMessage({event:'renderer-bound',id:message.id});
    await rebindRenderer(message.replay!==false);
  } else if(message.action==='retry') {
    await retryWorld();
  } else if(message.action==='population') {
    setPopulation(message.pack);
  } else if(message.action==='tuning') {
    if(message.values!==undefined) {
      validateTuning(message.values);
      const values=new Float32Array(message.values);
      world.validate_tuning(values);
      if(!message.validateOnly)world.set_tuning(values);
      return Array.from(values);
    }
    return Array.from(world.tuning());
  } else if(message.action==='durability') {
    world.set_durability(!!message.on,Number(message.lethal)||100);
    return true;
  } else if(message.action==='probe') {
    return message.points.map(p=>Array.from(world.surface(p[0],p[1])));
  } else if(message.action==='wreck-start') {
    const {pos,rot,scale,vel,parts,seed}=message;
    world.wreck_start(Float64Array.from(pos),Float32Array.from(rot),scale,Float32Array.from(vel),Float32Array.from(parts),seed>>>0);
    return true;
  } else if(message.action==='wreck-run') {
    return world.wreck_run(Math.min(240,message.steps|0));
  } else if(message.action!=='snapshot')throw new Error('Unknown world operation');
  settleAfterAction(message.action);
  return snapshot();
}
// One queued job: reply first, then publish deferred visuals so physics replies are never delayed.
export async function process(data) {
  let responded=false;
  try {
    const result=await handle(data),start=performance.now();
    postMessage({id:data.id,result});
    responded=true;
    if(data.action==='frame')timings.postMs+=performance.now()-start;
    // Publish visuals after replying; newly admitted materials wait for catch-up.
    if(data.action==='frame' && postFrameVisuals)finishFrame(data);
    else scheduleTerrainMaterials(data.action==='retry');
  }
  catch(error){
    if(responded)sceneFault(error);
    else postMessage({id:data.id,error:formatError(error)});
  }
}
