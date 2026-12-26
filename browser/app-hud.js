import {mapIcons} from './worldmap.js';
import {memoryUsage,gpuBytesOf,RateMeter} from './memory-budget.js';
import {maelstromCentre} from './clouds.js';
import {hudModel,engineLevels,levelStage} from './hud-model.js';
import {createRealDial,createRealEngines} from './swe1r/hud.js';
import {FlightHud} from './flight-hud.js';
export function installHud(app) {
const {audio,gib,client}=app;
const $=id=>document.getElementById(id);
Object.assign(app,{layoutHud,syncDurability,ownHud,landmarks,syncHud,memoryLine});
app.flashMem={};app.boostMem={};app.meters=document.querySelector('.meters');const ownLast={};
app.realHud=undefined;app.flightHud=new FlightHud($('flight-hud'));
// Each bottom HUD group is ~1/6 of the viewport width (96-320 px), at the Racer ratios: engine pair 67x62, dial 71x59.
function layoutHud(){const w=Math.round(Math.min(320,Math.max(96,innerWidth/6)));document.documentElement.style.setProperty('--hud-w',w+'px');if(!app.realHud)return;const d=$('swe1r-hud'),e=$('swe1r-heat');const r=Math.min(Math.max(devicePixelRatio||1,1),3),dh=Math.round(w*59/71),eh=Math.round(w*62/67);d.width=Math.round(w*r);d.height=Math.round(dh*r);e.width=Math.round(w*r);e.height=Math.round(eh*r);d.style.width=e.style.width=w+'px';d.style.height=dh+'px';e.style.height=eh+'px';app.dial=createRealDial(app.realHud,d);app.heatGauge=createRealEngines(app.realHud,e);}
addEventListener('resize',layoutHud);
layoutHud();
function syncDurability(){client.request('durability',{on:gib.durable,lethal:gib.on?gib.speed:400}).catch(()=>{});}
function ownHud(boost,hl=1,hr=1){const arc=$('heat-arc');if(!arc)return;const m=hudModel(boost),key=m.arc+'/'+hl+'/'+hr;if(ownLast.key===key)return;ownLast.key=key;arc.style.strokeDasharray=`${m.arc} 100`;const d=arc.closest('.speed-dial');if(d){d.dataset.stage=String(m.stage);d.dataset.hot=String(m.heat>=1);}const g=app.meters?.querySelector('.heat-twin');if(!g)return;g.dataset.warn=String(m.warn);g.setAttribute('aria-label',`Engine heat ${Math.round(m.heat*100)}%`);const lv=engineLevels(m.heat,hl,hr);g.querySelectorAll('.engine').forEach((e,i)=>{e.dataset.stage=String(levelStage(lv[i]));e.dataset.hot=String(lv[i]>=1);});g.dataset.hot='false';g.setAttribute('aria-label',`Engine heat ${Math.round(m.heat*100)}%, health ${Math.round(hl*100)}% / ${Math.round(hr*100)}%`);}
if(new URLSearchParams(location.search).has('test'))window.ownHudTest=ownHud;
app.dial=undefined;app.heatGauge=undefined;app.hudOn=false;app.countdownSprites=undefined;
function landmarks(){const m=client.info?.manifest;const wowf=/[?&]wowf=1\b/.test(globalThis.location?.search||'')||document.documentElement?.dataset?.app==='replay';return m?.world_bounds?(app.landmarkCache??=mapIcons(m,maelstromCentre(m),{wowf})):[];}
function syncHud(){app.hudOn=$('swe1r-hud-on').checked;}
$('swe1r-hud-on').addEventListener('change',syncHud);
$('swe1r-sfx').addEventListener('change',()=>{audio.sampleOn=$('swe1r-sfx').checked;});
const MiB=v=>((v||0)/1048576).toFixed(0),evictionRate=new RateMeter();
function memoryLine(s,stats) {
  const heap=performance.memory?.usedJSHeapSize,m=memoryUsage(s),gpu=gpuBytesOf(stats),rate=evictionRate.sample(m.evictions,performance.now());
  const cache=m.budget?` · cache ${MiB(m.used)} + GPU ${MiB(gpu)} / ${MiB(m.budget)} MiB · ${m.tiles} tiles · ${rate.toFixed(1)} evict/s`:'';
  return cache+` · ${heap?`JS heap ${MiB(heap)} MiB · `:''}wasm ${MiB(s.horizon?.wasmPeakBytes)} MiB · GPU terrain ${MiB(stats.terrainGpuBytes)} / scene ${MiB(stats.sceneGpuMeshBytes)} / coast water ${MiB(stats.coastalWaterGpuBytes)} MiB`;
}
}
