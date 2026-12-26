import * as wasmTypes from './pkg/flats_racer_web.js';
import {loadProp,loadPropTexture} from './craft-stream.js';
import {validateView} from './world-view.js';
import {MusicService} from './music.js';
import {SkyService} from './sky.js';
import {WorldMapService} from './worldmap.js';
import {HudArtService} from './hud-art.js';
import {ItemIconService} from './item-icons.js';
import {ready,source,world,manifest,timings,postFrameVisuals,openWorld,runFrame,restoreWorld,resetWorld,retryWorld,precacheTerrain,setReplayMode,
  requireWorld,setPopulation,setActorsOn,setWavesOn,waveMask,shoreRows,setMemoryBudget,stopLoadingArt,farAck,farReject,snapshot,settleAfterAction,rebindRenderer,
  finishFrame,scheduleTerrainMaterials,sceneFault} from './world-engine.js';
import {formatError,focusRegionOf,validateHop,validateSampleTime,validateParkedPose,validateTuning} from './world-worker-logic.js';
import {pod} from './world-engine.js';
import {validatePodControl} from './pod-attitude.js';

let music,sky,worldMap,hudArt,itemIcons,playerActor;

// Messages that must never wait behind the serialized world queue; returns true when consumed.
export function routeImmediate(data) {
  if(data.action==='stop-loading-art'){stopLoadingArt();return true;}
  if(data.action==='animate'){setActorsOn(data.on!==false);return true;}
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
  if(message.action==='player-actor'){
    const candidates=message.path?[String(message.path)]:[
      'Creature\\HighElf\\HighElfFemale_Mage.m2',
      'Character\\NightElf\\Female\\NightElfFemale.m2',
      'Character\\Human\\Female\\HumanFemale.m2',
    ];
    const skins=Array.isArray(message.skins)?JSON.stringify(message.skins):'[]';
    const geosets=Array.isArray(message.geosets)?JSON.stringify(message.geosets):null;
    for(const p of candidates){
      try{
        const bytes=await source.read(p,{background:false});
        const model=wasmTypes.SceneModel.m2(bytes,p,skins,geosets);
        const posed=JSON.parse(model.metadata());
        let asset;
        try{asset={vertices:model.vertices(),indices:model.indices(),batches:posed.batches};}finally{model.free();}
        const textures=[];
        for(const key of new Set(asset.batches.map(b=>b.texture&&b.texture.replaceAll('/','\\').toLowerCase()).filter(Boolean))){
          try{
            const tex=new wasmTypes.SceneTexture(await source.read(key,{background:false}));
            try{textures.push({key,...JSON.parse(tex.metadata()),rgba:tex.rgba()});}finally{tex.free();}
          }catch{}
        }
        playerActor?.actor?.free();
        let actor=null,anims={stand:0,walk:0,run:0,swimIdle:0,swim:0,mount:0};
        try{
          actor=wasmTypes.SceneActor.create(bytes,p,skins,geosets);
          anims={
            stand:actor.duration(0),
            walk:actor.duration(4),
            run:actor.duration(5),
            swimIdle:actor.duration(41),
            swim:actor.duration(42),
            mount:actor.duration(91),
          };
        }catch{}
        playerActor={actor,path:p,vertexCount:actor?actor.vertex_count():0,anims};
        return {path:p,asset,textures,bounds:posed.bounds,anims,skyElf:p.includes('skyelf_female')};
      }catch{}
    }
    return null;
  }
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
