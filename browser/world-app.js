import {WorldClient} from './world-client.js';
import {WorldRenderer} from './world-renderer.js';
import {restoreDataFolder,authorizeDataFolder} from './asset-folder.js';
import {ARCHIVE_DATA_SOURCE} from './archive-flag.js';
import {WorldInput} from './world-input.js';
import {WorldAudio} from './world-audio.js';
import {sourceToRender} from './renderer-actors.js';
import {TUNING_FIELDS} from './world-tuning.js';
import {CameraCollision} from './camera-collision.js';
import {LoadingArt} from './loading-art.js';
import {MusicPlayer} from './world-music.js';
import {MapPanel} from './map-panel.js';
import {BODIES} from './bodies.js';
import {teleportModePlan,seatPose,flyFromDrive} from './teleport-mode.js';
import {bootChoice,writeChoice,tracksFor,normalizeChoice,setRuntimeSkins} from './vehicles.js';
import {activeBody} from './body-shaders.js';
import {initSwe1rRow,onSwe1r} from './swe1r/ui.js';
import {podSkinList} from './swe1r/skin.js';
import {SFX,HEAT,WIPEOUT_NAMES,POD_ENGINES,loadSfx} from './swe1r/sfx.js';
import {loadHudSprites,loadCountdownSprites,createDial,createHeatGauge} from './swe1r/hud.js';
import {installHud} from './app-hud.js';
import {installSettings} from './app-settings.js';
import {installRadio} from './app-radio.js';
import {installLoading} from './app-loading.js';
import {installPose} from './app-pose.js';
import {applyUiArt} from './ui-art.js';
import {installInput} from './app-input.js';
import {sharedKeymap} from './keymap.js';
import {installGarage} from './app-garage.js';
import {installRace} from './app-race.js';
import {installFrame} from './app-frame.js';
import {installLaunch} from './app-launch.js';
import {installTimelapse} from './timelapse.js';
import {createWorldTest} from './app-hooks.js';
const app={keymap:sharedKeymap()};
const $=id=>document.getElementById(id);const canvas=$('world');const keys=new Set();
const input=new WorldInput();const audio=new WorldAudio();
const cameraCollision=new CameraCollision();
const evidence={ready:false,frames:0,errors:[],mode:'drive'};
window.worldEvidence=evidence;
app.choice=bootChoice();app.tracks=[];app.race=undefined;app.raceBest=undefined;app.promptTrack=undefined;app.goUntil=0;app.boardTimer=0;app.againTrack=undefined;app.againUntil=0;
app.landmarkCache=undefined;app.flightSpeed=0;app.renderer=undefined;app.folder=undefined;app.flight=undefined;app.running=false;app.busy=false;app.last=0;app.frames=0;app.hudTime=0;app.hudFrames=0;app.permissionNeeded=false;
app.orbit=[0,0];app.dragging=false;app.mouseButtons=0;app.soundAttempt=0;app.soundError='';app.soundTime=0;app.reportTimer=undefined;app.testPads=undefined;app.frozenPresentation=false;app.tuningValues=TUNING_FIELDS.map(f=>f[1]);
const defaults={horizon:true,scenery:true,distant:true,controls:'native',cameraDistance:15,cameraSeconds:.5,sound:true,cockpit:false,clouds:true,planet:true,globeMesh:true,globeRegistry:true,cloudQuality:'auto',weather:true,weatherQuality:'auto',music:true,particles:'medium',animateNpcs:true,creatureCollision:true,waves:true,timeScale:1};
const settings={...defaults};
const gib={on:true,speed:100,overheat:true};const gibMem={};
const loading=$('loading-screen');
const loadingArt=new LoadingArt($('loading-art'),$('loading-bar-art'),loading);
// A podracer teleported to another body is seated on that body's ground: fly over the site until its terrain streams, then offer the pod to the physics at rising heights.
async function seatPod(plan,icon) {
  app.report(`Seating pod at ${icon.label}...`,true);
  app.flight=plan.flight;app.pendingFrame=plan.frame;app.space=undefined;app.race?.jump();app.renderer.camera=undefined;app.running=true;
  for(let attempt=0;attempt<40;attempt++) {
    await app.loadingFrame();
    await new Promise(r=>setTimeout(r,100));
    try {
      const state=await client.request('restore',{pose:seatPose(plan.seat,Math.floor(attempt/6))});
      app.flight=undefined;app.space=undefined;client.state=state;app.renderer.camera=undefined;app.running=true;app.report(`Teleported to ${icon.label}.`,true);return;
    } catch {}
  }
  app.report(`Terrain at ${icon.label} did not load; staying in fly mode.`,true);
}
const mapPanel=new MapPanel({dialog:$('map-panel'),canvas:$('map-canvas'),stage:$('map-stage'),status:$('map-status'),close:$('map-close')},{
  requestArt:names=>client.worldmap(names),  pose:()=>activeBody().id==='azeroth'&&!(app.flight?(app.flightFrame??'E')!=='E':client.state?.frame?.[0])?app.flight??client.state?.telemetry:undefined,tracks:()=>tracksFor(app.tracks,app.choice.vehicle,activeBody().id),
  bodies:()=>app.renderer?.sharedSpace?Object.values(BODIES).filter(b=>b.rail).map(b=>({id:b.id,label:b.label??b.id[0].toUpperCase()+b.id.slice(1)})):[],
  teleport:icon=>app.arrival(async()=>{
    try{await app.launch.cancel();}catch(error){app.fail(error);return;}
    const plan=teleportModePlan(icon,activeBody().id,!app.flight);
    // The in-page well swap needs the app idle, so it runs before the operation that places the pose.
    if(plan.swap) {
      // The target's resident engine may still be warming (or the app mid-operation): wait for it instead of refusing, and only reload into the body as a last resort.
      const ready=()=>{const e=app.engines?.[plan.body];return !app.busy&&e?.worker&&e.info&&app.renderer?.bodyPrepared?.(plan.body);};
      for(let i=0;i<240&&!ready()&&app.engines?.[plan.body];i++){if(i===0)app.report(`Preparing ${icon.label}...`,true);await new Promise(r=>setTimeout(r,250));}
      if(!(await app.soiSwap(plan.body))){
        if(plan.pose&&app.soiHandoff){app.report(`Loading ${icon.label}...`,true);app.soiHandoff(plan.body,plan.pose);return;}
        app.report(`Cannot reach ${icon.label}.`,true);return;
      }
    }
    if(plan.seat){await seatPod(plan,icon);return;}
    if(plan.pose){app.flight=plan.pose;app.pendingFrame=plan.frame;app.space=undefined;app.race?.jump();app.renderer.camera=undefined;app.running=true;app.report(`Teleported to ${icon.label}.`,true);return;}
    return app.operation(async()=>{
      app.flight=undefined;client.state=await client.request(icon.reset?'reset':'restore',icon.reset?undefined:{pose:icon.pose});app.race?.jump();
      app.renderer.camera=undefined;app.running=true;$('error').hidden=true;if(plan.mode==='fly'&&client.state?.telemetry){app.flight=flyFromDrive(client.state.telemetry,plan.lift);app.space=undefined;}app.report(`Teleported to ${icon.label}.`,true);
    });
  },`Loading ${icon.label}`).catch(error=>app.fail(error)),
});
mapPanel.dialog.addEventListener('close',()=>canvas.focus());
mapPanel.dialog.addEventListener('keydown',event=>{if(app.keymap.matches('ui.map',event)&&!event.repeat){event.preventDefault();mapPanel.toggle();}});
const music=new MusicPlayer({request:fields=>client.music(fields),context:()=>audio.context});
const client=new WorldClient(data=>{
  try {
    evidence.eventRevision=(evidence.eventRevision||0)+1;
    if(data.event==='progress'){if(!evidence.ready){app.report(data.text);app.loadingProgress(data);}}
    else if(data.event==='music')music.event(data);else if(data.event==='climate')app.climate?.event(data);
    else if(data.event==='creature-sound'){const r=app.renderer,reg=r?.manifest?.regions[r.sceneRegion];if(reg)void audio.spatial(data.path,data.bytes,sourceToRender(reg,[data.x,data.y,data.z]),r.view).catch(()=>{});}
    else if(data.event==='sky')app.renderer.setSky(data);
    else if(data.event==='sky-dome')app.renderer.setSkyDome(data);
    else if(data.event==='worldmap'||data.event==='worldmap-tiles')mapPanel.event(data);
    else if(data.event==='hud-art')app.flightHud?.art(data);
    else if(data.event==='ui-art')void applyUiArt(data);
    else if(data.event==='item-icons')app.timelapse?.onItemIcons(data.icons);
    else if(data.event==='precache-progress')app.timelapse?.onPrecacheProgress(data);
    else if(data.event==='loading-art')loadingArt.event(data);
    else if(data.event==='loading-art-warning'){
      console.warn(data.message);
      if(loading.open)$('loading-warning').textContent=data.message;
    }
    else {
      if((data.event==='horizon'||data.event==='horizon-material')&&activeBody().id==='azeroth')mapPanel.far(data);
      cameraCollision.event(data);
      if(data.event==='collision'){app.renderer.cameraFloor=(x,y,z)=>cameraCollision.floorY(x,y,z);app.renderer.clipCamera=(pivot,point,origin)=>{
        const pointWithClearance=cameraCollision.clip(pivot,point,origin);
        app.renderer.cameraCollisionReady=cameraCollision.ready;
        return pointWithClearance;
      };}
      else app.renderer.event(data);
    }
    return true;
  } catch(error){
    if(data.event==='far-scene')app.renderer.clearFar();else app.running=false;
    app.fail(error);return false;
  }
},error=>{app.running=false;app.fail(error);},()=>app.running&&!app.busy&&!app.arriving&&!document.hidden&&!app.frozenPresentation);
Object.assign(app,{canvas,keys,input,audio,cameraCollision,evidence,defaults,settings,gib,gibMem,loading,loadingArt,mapPanel,music,client});
const isReplayApp=document.documentElement.dataset.app==='replay'||new URLSearchParams(location.search).has('replay');
installHud(app);
installSettings(app);
installRadio(app);
installLoading(app);
installPose(app);
installInput(app);
if(!isReplayApp){installGarage(app);installRace(app);installLaunch(app);}
else{app.renderGarage=()=>{};app.garage={open:false};app.raceMenu=$('race-menu');app.withOverrides=async list=>list;app.applySkin=()=>{};app.raceAgain=()=>{};app.wreckLocked=()=>false;app.launch={cancel:async()=>{}};}
installTimelapse(app);
installFrame(app);
async function start() {
  try {
    app.renderer=await WorldRenderer.create(canvas,error=>{app.running=false;app.fail(error);});
    // Scene/terrain uploads are spread over frames (4 ms each) instead of landing as one 20-110 ms message handler.
    app.renderer.uploadBudget=4;
    app.renderer.onEventError=(error,data)=>{if(data?.event==='far-scene')app.renderer.clearFar();else app.running=false;app.fail(error);};
    $('select').disabled=false;$('fallback').disabled=false;evidence.started=performance.now();
    app.report('');
    if('serviceWorker' in navigator) {
      await navigator.serviceWorker.register('./sw.js');
      $('offline').textContent='Offline ready.';
    }
    initSwe1rRow();
    if(ARCHIVE_DATA_SOURCE)(await import('./archive-ui.js')).installArchiveSource(app);
    onSwe1r(async r=>{
      if(!r){setRuntimeSkins('swe1r',[]);if(app.choice.skin.startsWith('swe1r-')){app.choice=normalizeChoice({...app.choice,skin:'rocket'});writeChoice(app.choice);app.applySkin();}app.garagePick=normalizeChoice(app.garagePick);app.dial=undefined;app.heatGauge=undefined;app.realHud=undefined;$('swe1r-heat').hidden=true;app.countdownSprites=undefined;app.voiceReader=undefined;$('swe1r-hud').hidden=true;app.syncHud();$('swe1r-hud-row').hidden=true;$('overheat-row').hidden=true;$('swe1r-sfx-row').hidden=true;audio.sampleOn=false;if(app.garage.open)app.renderGarage();return;}
      setRuntimeSkins('swe1r',podSkinList());if(app.garage.open)app.renderGarage();
      app.voiceReader=r;fetch('./swe1r/voice-map.json').then(x=>x.ok?x.json():{}).then(m=>{app.voiceMap=m;}).catch(()=>{});
      const raw=await loadSfx(r,[...Object.values(SFX),...Object.values(POD_ENGINES),...WIPEOUT_NAMES,...HEAT.klaxon,HEAT.coolOn,HEAT.cool]).catch(()=>new Map());
      loadCountdownSprites(r).then(s=>{app.countdownSprites=s||undefined;}).catch(e=>console.error('SWE1R countdown',e));
  loadHudSprites(r).then(s=>{if(!s)return;if(s.real){app.realHud=s.real;app.layoutHud();}else{app.realHud=undefined;app.dial=createDial(s,$('swe1r-hud'));app.heatGauge=s.heat&&createHeatGauge(s.heat,$('swe1r-heat'));}$('swe1r-hud-row').hidden=false;$('overheat-row').hidden=false;app.syncHud();}).catch(e=>console.error('SWE1R HUD',e));
      if(raw.size){audio.sampleOn=$('swe1r-sfx').checked;$('swe1r-sfx-row').hidden=false;await audio.useSamples(raw);}});
    const moonEntry=new URLSearchParams(location.search).get('body')==='elune';
    app.folder=moonEntry?undefined:await restoreDataFolder().catch(()=>undefined);
    app.soiHandoff=(parent,pose)=>{if(parent!=='elune'||moonEntry)return;sessionStorage.setItem('elune-landing',JSON.stringify(pose.slice(0,5)));const q=new URLSearchParams(location.search);q.set('body','elune');q.set('bodies','');location.search=q.toString();};
    if(moonEntry)await app.open('elune');
    const landing=moonEntry&&sessionStorage.getItem('elune-landing');
    if(landing){sessionStorage.removeItem('elune-landing');app.flight=JSON.parse(landing);}
    else if(app.folder) {
      if(await authorizeDataFolder(app.folder))await app.open(app.folder);
      else {app.permissionNeeded=true;app.showReconnect(true);
        $('permission').textContent='Click to allow reading your remembered folder.';}
    }
    if(new URLSearchParams(location.search).has('test'))window.worldTest=createWorldTest(app);
    if(isReplayApp&&app.timelapse){app.timelapse.open();}
    requestAnimationFrame(app.frame);
  } catch(error){app.fail(error);}
}
start();
