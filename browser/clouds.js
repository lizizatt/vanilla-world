// Procedural cumulus slab: one camera-following quad whose fragments march a short ray through a layer of
// analytic noise density, with a maelstrom (eye, eye wall, spiral arms) around a vortex centre. No textures or extra passes.
import {PLANET_RADIUS,WORLD_CENTRE,planetFrame} from './space.js';
import {activeFramedBody} from './body-shaders.js';
import {cloudShellRadius,cloudAltitudeAt,CLOUD_RADIUS_GROUND_SCALE} from './terrain-transition.js';
import {flowWGSL,FLOW,MASK,bakeLandMask} from './cloud-flow.js';
import {weatherWGSL,WEATHER_LOOK} from './weather-wgsl.js';
import {WEATHER} from './weather-config.js';
import {spaceLook} from './weather-field.js';
import {createRegistry,defaultManifest} from './tile-registry.js';
import {CLOUD_ALTITUDE,CLOUD_THICKNESS,CLOUD_HALF_SIZE,HYJAL_SUMMIT,CLOUD_ALTITUDE_FACTOR,CLOUD_TOWER,WHIRLPOOL_DIP,MAELSTROM,MAELSTROM_MAP,KALIMDOR_NORTH_SHIFT,FUNNEL,FUNNEL_STEPS,tier} from './cloud-config.js';
export * from './cloud-config.js';

export function maelstromCentre(manifest) {
  if(!manifest.world_bounds)return [1e9,1e9]; // a moon has no Azeroth layout: callers already treat this as "no maelstrom"
  const o=manifest.ocean,[kalimdor,east]=manifest.world_bounds.map((b,i)=>{
    const placement=manifest.regions[i].placement[1];
    return placement+(i?0:KALIMDOR_NORTH_SHIFT)+(b[1]+(i?MAELSTROM_MAP.easternDown:MAELSTROM_MAP.kalimdorDown)*(b[3]+1-b[1]))*1600/3;
  });
  return [o[0]+MAELSTROM_MAP.across*(o[2]-o[0]),(kalimdor+east)/2];
}

// Sun direction from the Light.dbc half-minute clock (1440 = noon): east at 6:00 (720), overhead at noon, west at 18:00, with a fixed southward lean.
export function sunDirection(timeOfDay) {
  const a=Math.PI*(timeOfDay-720)/1440,v=[Math.cos(a),Math.sin(a),.35],n=Math.hypot(...v);
  return v.map(x=>x/n);
}

// The cloud layer is always the curved shell at true planet radius (no flat path), at every altitude down to the ground.
// kappa = 1 / R is the curvature of the cloud shells (1 / yd); space blends the fade/fog distance origin to the shell entry.
/** Seen from space the 520 yd sheet is viewed nadir, so its sparse low-layer puffs barely register: raise coverage and optical depth with planet.farBoost (set only for other-body passes, so every active-body view is unchanged). */
export const FAR_COVER=.2,FAR_ABSORB=4;
export const SHELL_CURVATURE=1/PLANET_RADIUS;
/** Curvature used for the shells at an eye altitude: flatter near the ground, the true 1/R from altitude (see cloudShellRadius). */
export const shellCurvatureAt=altitude=>1/cloudShellRadius(altitude,PLANET_RADIUS);
/** 0 (flat ground) .. 1 (globe): the terrain bend weight, recovered from the shell curvature exactly as the shader's shellBend(). */
export const shellBendFromCurvature=k=>{const g=1/CLOUD_RADIUS_GROUND_SCALE;return Math.min(Math.max((k*PLANET_RADIUS-g)/(1-g),0),1);};
export function cloudUniform(view,time,daylight,manifest,near,game,out=new Float32Array(60),timeOfDay=1440,planet={bend:0,space:0}) {
  const [x,z]=maelstromCentre(manifest),sun=sunDirection(timeOfDay);
  out.set([...view.eye,200000,...view.right,view.aspect,...view.up,time,...view.look,daylight,x,z,cloudAltitudeAt(view.eye[1],PLANET_RADIUS),CLOUD_HALF_SIZE,near]);
  const f=planetFrame(view.eye[0],view.eye[2],activeFramedBody().centre);
  out.set([shellCurvatureAt(view.eye[1]),planet.space,planet.flowScale??1,planet.flowCycles??(time/FLOW.period)%1],44);
  out.set([...f.east,WORLD_CENTRE[0],...f.up,WORLD_CENTRE[1],...f.south,PLANET_RADIUS],48);
  out.set([...sun,sun[1]],32);out.set([1,.96,.88,0],36);out.set([.55,.6,.7,0],40);
  // Zone lighting fades to the global sun/sky look by the lowest cloud base (planet.zone 1..0), so orbit is lit by the sun alone.
  if(game){
    const k=1-Math.min(Math.max(planet.zone??1,0),1),mixTo=(c,d)=>c.map((v,i)=>v+(d[i]-v)*k);
    out.set([...mixTo(game.cloud,[1,1,1]),1,...mixTo(game.fog,[.08,.15,.2]),0],24);
    if(game.sun)out.set([...mixTo(game.sun,[1,.96,.88]),0],36);if(game.cloud2)out.set([...mixTo(game.cloud2,[.55,.6,.7]),1],40);
  }
  out[31]=planet.tierMix??0;out[39]=planet.farBoost??0;out[21]=planet.wet??0;out[22]=planet.weatherOn??0;
  // From-above rain look: eye height over the cloud top (the 520 yd sheet) ramps the streaked, darker precipitation in; only on tiers that ask for it (planet.rainStreak).
  out[23]=spaceLook(view.eye[1]-(out[18]+CLOUD_THICKNESS/2),planet.rainStreak??0);
  return out;
}
/** Seconds for the Standard/High cloud tier crossfade. */
export const TIER_FADE_SECONDS=.8;
/** Moves the High-tier weight toward `target` (0 Standard, 1 High) at a constant rate; big frame hitches are clamped. */
export const stepTierMix=(mix,target,dt)=>{const s=Math.min(Math.max(dt,0),.1)/TIER_FADE_SECONDS;return mix<target?Math.min(target,mix+s):Math.max(target,mix-s);};

const COMMON_HEAD=`
struct C {eye:vec4f,right:vec4f,up:vec4f,look:vec4f,cloud:vec4f,near:vec4f,tint:vec4f,fog:vec4f,sun:vec4f,sunCol:vec4f,cloud2:vec4f,bend:vec4f,fe:vec4f,fu:vec4f,fs:vec4f};
@group(0) @binding(0) var<uniform> c:C;
@group(0) @binding(1) var sceneDepth:texture_depth_2d;
fn hash(p:vec2f)->f32 {return fract(sin(dot(p,vec2f(127.1,311.7)))*43758.5453);}`;
/** Shell geometry shared with the weather curtain: needs a `c:C` uniform with eye, bend and fe/fu/fs (the cloud camera block). */
export const SHELL_WGSL=`
// Curved cloud shells (planet view): the layer is a spherical shell of effective radius 1/kappa under the eye. These are scaled by kappa so
// the flat limit (kappa -> 0) stays finite: roots of a t^2 + 2 b t + cc = 0 for the sphere at altitude y; returns (near, far) or (1e30, -1e30).
fn shellRoots(e:f32,dy:f32,y:f32)->vec2f {
  let k=c.bend.x;let a=max(k,1e-9);
  let b=(1.0+k*e)*dy;let cc=(e-y)*(2.0+k*(e+y));
  let disc=b*b-a*cc;
  if(disc<0.0){return vec2f(1e30,-1e30);}
  let sq=sqrt(disc);
  var q=-(b+select(-sq,sq,b>=0.0));
  if(abs(q)<1e-12){q=-1e-12;}
  let t1=q/a;let t2=cc/q;
  return vec2f(min(t1,t2),max(t1,t2));
}
// Local up (render frame) at an eye-relative point on the shells.
fn upAt(rel:vec3f)->vec3f {
  let k=c.bend.x;
  return normalize(vec3f(k*rel.x,1.0+k*(rel.y+c.eye.y),k*rel.z));
}
// Eye-relative point -> world (x, height, z). Heights are above the shells' sea level and the horizontal position
// is the equirectangular planet mapping (same as the globe), with the arc scaled from the effective radius to the true one.
fn worldAt(rel:vec3f)->vec3f {
  let k=c.bend.x;
  let u=rel.y+c.eye.y;let hd2=dot(rel.xz,rel.xz);
  let ry=1.0+k*u;let qs=sqrt(k*k*hd2+ry*ry);
  let h=(k*hd2+u*(2.0+k*u))/(qs+1.0);
  let hd=sqrt(hd2);
  let thetaE=atan2(k*hd,ry);
  let theta=thetaE/(k*${PLANET_RADIUS}.0);
  let hx=select(vec2f(1.0,0.0),rel.xz/hd,hd>1e-3);
  let n=vec3f(sin(theta)*hx.x,cos(theta),sin(theta)*hx.y);
  let pv=c.fe.xyz*n.x+c.fu.xyz*n.y+c.fs.xyz*n.z;
  let lat=asin(clamp(pv.y,-1.0,1.0));let lon=atan2(pv.z,pv.x);
  let flat=c.eye.xz+hx*(thetaE/k);
  let b=shellBend();
  return vec3f(mix(flat.x,c.fe.w+c.fs.w*lon,b),h,mix(flat.y,c.fu.w-c.fs.w*lat,b));
}
// How far the terrain bend has curved the ground onto the globe (0 flat .. 1 globe), recovered from the shell curvature so clouds blend flat/equirect exactly as the terrain does.
fn shellBend()->f32 {
  let g=${1/CLOUD_RADIUS_GROUND_SCALE};
  return clamp((c.bend.x*${PLANET_RADIUS}.0-g)/(1.0-g),0.0,1.0);
}`;
const COMMON_TAIL=`
fn vnoise(p:vec2f)->f32 {
  let i=floor(p);let f=fract(p);let s=f*f*(3.0-2.0*f);
  return mix(mix(hash(i),hash(i+vec2f(1,0)),s.x),mix(hash(i+vec2f(0,1)),hash(i+vec2f(1,1)),s.x),s.y);
}`;
const COMMON=COMMON_HEAD+SHELL_WGSL+COMMON_TAIL;
const M=MAELSTROM;
const F=FUNNEL;
// One fullscreen ray march samples the cumulus sheet and the funnel together, always taking whichever sample is nearer,
// so the two volumes occlude each other in true front-to-back order. Both are clipped to the scene depth.
// High tier: the sheet's noise comes from a tiling 64^3 texture (bakeCloudNoise) and each step takes one light tap toward the sun.
const HIGH_BINDINGS=`
@group(0) @binding(2) var noise:texture_3d<f32>;
@group(0) @binding(3) var nsamp:sampler;`;
const HIGH_NOISE=`
fn cloudNoise(Q:vec3f,up:vec3f,pos:vec3f,t:f32,hf:f32)->f32 {
  let u=(Q+up*(pos.y*3.0-t*4.0))/6500.0;
  let lo=textureSampleLevel(noise,nsamp,u,0.0);
  let hi=textureSampleLevel(noise,nsamp,u*2.6+.37,0.0);
  return .35*vnoise3(Q/2600.0)+.5*lo.r+.15*hi.g;
}`;
const STD_NOISE=`
fn cloudNoise(Q:vec3f,up:vec3f,pos:vec3f,t:f32,hf:f32)->f32 {
  let q=Q/2600.0;
  let n=.55*vnoise3(q)+.3*vnoise3(q*2.3+7.0)+.15*vnoise3(q*5.1+3.0);
  return n*.78+.22*vnoise3(Q/650.0+vec3f(hf*3.1,hf*1.7,hf*2.3));
}`;const HIGH_TAP=`
      let sd=sheetDensity(worldAt(rel+c.sun.xyz*ss*2.5),t).x;
      let shade=mix(mix(.65,1.0,exp(-sd*2.0)),1.0,smoothstep(.7,1.0,hf))*(1.0+.8*pow(max(dot(dir,c.sun.xyz),0.0),6.0));`;
const MASK_BINDINGS=`
@group(0) @binding(4) var landMask:texture_2d<f32>;
@group(0) @binding(5) var maskSamp:sampler;
// Baked land/ocean mask (cloud-flow.js bakeLandMask): x = land, y = windward lift, z = coastal convergence (both -1..1).
fn maskAt(lat:f32,lon:f32)->vec3f {
  let m=textureSampleLevel(landMask,maskSamp,vec2f(lon/6.2831853+.5,.5-lat/3.14159265),0.0);
  return vec3f(m.r,m.g*2.0-1.0,m.b*2.0-1.0);
}`;
const build=high=>COMMON+flowWGSL()+weatherWGSL()+(high?HIGH_BINDINGS:'')+MASK_BINDINGS+`
struct V {@builtin(position) clip:vec4f,@location(0) ndc:vec2f};
@vertex fn vs(@builtin(vertex_index) i:u32)->V {
  var q=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
  var v:V;v.clip=vec4f(q[i],0.5,1);v.ndc=q[i];return v;
}
const THICK=${CLOUD_THICKNESS.toFixed(1)};
const UP=${tier(high).tower.up}.0;
const DOWN=${tier(high).tower.down}.0;
${high?HIGH_NOISE:STD_NOISE}
fn cloudBody(sp:Sph,d:vec2f,pos:vec3f,t:f32,tau:f32,drag:f32,base:f32,wall:f32,sr:f32)->vec3f {
  let s=flowShift(sp.lat,d,tau,drag);
  let Q=sp.up*${PLANET_RADIUS}.0+sp.e*s.x+sp.n*s.y;
  // Precipitation cell at the same advected point: it rides the deck, swells the cover and darkens it (c.near.y = climate wetness, c.near.z = weather on).
  var P=0.0;var coverage=base;
  if(c.near.z>0.0&&(base>${WEATHER.coverage[0]}||sr>0.0)){let gate=wxCoverageGate(base);P=max(wxCellIntensity(Q,t)*gate*c.near.y,sr*smoothstep(${WEATHER.storm.cover[0]},${WEATHER.storm.cover[1]},base))*c.near.z;
    // From above (c.near.w = 0..1) the same P reads as wind-stretched virga streaks, no particles.
    if(c.near.w>0.0){P=wxSpaceRain(P,vnoise3(vec3f(dot(Q,sp.e),dot(Q,sp.n),pos.y)/vec3f(${WEATHER.space.stretch.map(x=>x.toFixed(1)).join(',')})),c.near.w);}
    coverage=min(base+${WEATHER_LOOK.coverage}*P,.95);}
  // Dense columns grow upward (towering tops) and a little downward, billowing slowly; low coverage keeps the flat sheet.
  let grow=smoothstep(.45,.95,coverage)*mix(.4,1.0,vnoise3(Q/3800.0+vec3f(t*.012,-t*.009,0.0)));
  let hf=clamp((pos.y-(c.cloud.z-THICK*.5-DOWN*grow))/(THICK+(UP+DOWN)*grow),0.0,1.0);
  let n=cloudNoise(Q,sp.up,pos,t,hf);
  let top=(n-(1.0-coverage))*(2.2+1.6*wall);
  return vec3f(smoothstep(0.0,.3,top-hf*.9)*smoothstep(0.0,.1,hf+.05),hf,P);
}
// Offset from the storm centre with the longitude wrapped to the nearest turn: worldAt returns lon in (-pi, pi], so on the far side of the globe the raw difference is a whole circumference off.
// Far / other-body views (sunCol.w>0): the great-circle offset in the storm's tangent plane (azimuthal equidistant) from the already computed sphere point. The chart difference jumps by a whole turn on the meridian opposite the storm, which tore the arms, vortex and flow shift there; this is continuous everywhere but the antipodal point.
fn stormOffsetSphere(p:Sph)->vec2f {
  let s=sphereAt(c.cloud.xy);
  let cg=clamp(dot(p.up,s.up),-1.0,1.0);
  let v=p.up-s.up*cg;let h=vec2f(dot(v,s.e),dot(v,s.n));let l=length(h);
  let dir=select(vec2f(1.0,0.0),h/max(l,1e-9),l>1e-6);
  return vec2f(dir.x,-dir.y)*(acos(cg)*${PLANET_RADIUS}.0);
}
fn stormOffset(xz:vec2f)->vec2f {
  let turn=${(2*Math.PI*PLANET_RADIUS).toFixed(1)};let d=xz-c.cloud.xy;
  return vec2f(d.x-turn*round(d.x/turn),d.y);
}
fn sheetDensity(pos:vec3f,t:f32)->vec4f {
  let sp=sphereAt(pos.xz);var d=stormOffset(pos.xz);if(c.sunCol.w>0.0){d=stormOffsetSphere(sp);}let r=length(d);
  // Noise is sampled at the 3D point on the planet (cloud-flow.js sphereAt), so it stays isotropic toward the poles; flowShift advects that point.
  // North is -z, so atan2(-z,x) grows counter-clockwise on the map.
  let a=atan2(-d.y,d.x);
  let arm=smoothstep(.2,.8,.5+.5*cos(${M.arms.toFixed(1)}*(a+${M.pitch}*log(max(r,1.0)/1000.0)-t*${M.spin})));
  let storm=exp(-r/${M.radius.toFixed(1)});
  let wall=exp(-pow((r-${M.wallRadius.toFixed(1)})/(${M.wallRadius.toFixed(1)}*.35),2.0));
  let eye=smoothstep(${M.eyeRadius.toFixed(1)},${(M.eyeRadius*1.5).toFixed(1)},r);
  // Away from the storm the global cells set the cover, with faint spiral arms reaching far out.
  let lm=maskAt(sp.lat,sp.lon);let drag=1.0-${MASK.drag}*lm.x;
  let landCov=${MASK.lift}*max(lm.y,0.0)*lm.x+${MASK.coast}*max(lm.z,0.0)-${MASK.dry*.5}*lm.x;
  let base=.4+(bandCoverage(sp.lat)+landCov+exp(-r/${FLOW.vortex.armReach.toFixed(1)})*(arm-.5)*${FLOW.vortex.armCover})*(1.0-storm);
  let coverage=clamp(mix(base,mix(.1,.95,arm),storm)+.6*wall+${FAR_COVER}*c.sunCol.w,0.0,.95)*eye;
  // Two-phase flow map: each phase samples the noise displaced by the wind for its age, crossfaded near the resets; a single phase most of the time.
  let fp=flowPhase(c.bend.w,c.bend.z);
  let sr=wxStormRain(storm,eye);var bh:vec3f;
  if(fp.z>=1.0){bh=cloudBody(sp,d,pos,t,fp.x,drag,coverage,wall,sr);}
  else if(fp.z<=0.0){bh=cloudBody(sp,d,pos,t,fp.y,drag,coverage,wall,sr);}
  else{bh=mix(cloudBody(sp,d,pos,t,fp.y,drag,coverage,wall,sr),cloudBody(sp,d,pos,t,fp.x,drag,coverage,wall,sr),fp.z);}
  let body=bh.x;let hf=bh.y;
  return vec4f(body,storm*(.55+.45*smoothstep(${(M.eyeRadius).toFixed(1)},${(M.wallRadius*2).toFixed(1)},r)),hf,bh.z);
}
const BASE=${(CLOUD_ALTITUDE-CLOUD_THICKNESS*.5).toFixed(1)};
const SEA=${F.seaLevel.toFixed(1)};
const TOP=${(CLOUD_ALTITUDE+F.top).toFixed(1)};
fn radius(h:f32,y:f32)->f32 {
  let up=mix(${F.baseRadius.toFixed(1)},${F.topRadius.toFixed(1)},pow(h,${F.flare.toFixed(2)}));
  return mix(${F.skirtRadius.toFixed(1)},up,pow(smoothstep(SEA,BASE,y),.5));
}
// Inverse of worldAt: a flat world point (x, height, z) -> eye-relative render-frame position on the curved shells, so the funnel sits on the same
// equirectangular globe mapping as the cloud sheets and the globe.
fn shellFwdAt(w:vec3f,b:f32)->vec3f {
  let k=c.bend.x;
  let lon=(w.x-c.fe.w)/c.fs.w;let lat=-(w.z-c.fu.w)/c.fs.w;
  let pv=vec3f(cos(lat)*cos(lon),sin(lat),cos(lat)*sin(lon));
  let n=vec3f(dot(pv,c.fe.xyz),dot(pv,c.fu.xyz),dot(pv,c.fs.xyz));
  let thG=acos(clamp(n.y,-1.0,1.0))*k*${PLANET_RADIUS}.0;
  let hg=length(n.xz);let dg=select(vec2f(1.0,0.0),n.xz/hg,hg>1e-6);
  let df=w.xz-c.eye.xz;let lf=length(df);
  let thF=lf*k;let dfl=select(vec2f(1.0,0.0),df/lf,lf>1e-3);
  let th=mix(thF,thG,b);let hx=normalize(mix(dfl,dg,b)+vec2f(1e-6,0.0));
  let Re=1.0/k;let r=Re+w.y;
  return vec3f(hx.x*r*sin(th),r*cos(th)-Re-c.eye.y,hx.y*r*sin(th));
}
// The blended mapping has no closed inverse, so refine the guess by the horizontal error of worldAt (exact at b = 0 and 1).
fn shellFwd(w:vec3f)->vec3f {
  let b=shellBend();
  var t=w;var p=shellFwdAt(t,b);
  if(b>0.0&&b<1.0){
    for(var i=0;i<2;i++){let e=worldAt(p);t=vec3f(t.x-(e.x-w.x),w.y,t.z-(e.z-w.z));p=shellFwdAt(t,b);}
  }
  return p;
}
fn funnelDensity(pos:vec3f,t:f32)->vec2f {
  let h=clamp((pos.y-BASE)/(TOP-BASE),0.0,1.0);
  let d=stormOffset(pos.xz);let r=length(d);
  let rel=r/radius(h,pos.y);
  // North is -z, so the swirl turns counter-clockwise on the map like the maelstrom arms.
  let a=atan2(-d.y,d.x)+${F.twist.toFixed(2)}*h-t*${F.spin.toFixed(10)};
  let n=.6*vnoise(vec2f(cos(a),sin(a))*2.6+vec2f(h*9.0,rel*3.0))+.4*vnoise(vec2f(cos(a*2.0),sin(a*2.0))*4.0+vec2f(h*23.0-t*.3,rel*6.0));
  let shell=smoothstep(1.05,.55,rel)*(.5+.9*n);
  // Sparse near the base: dust thins to baseDensity at sea level, full density by sparseHeight above it.
  let thin=mix(${F.baseDensity.toFixed(3)},1.0,smoothstep(SEA,SEA+${F.sparseHeight.toFixed(1)},pos.y));
  let body=shell*thin*smoothstep(SEA,SEA+250.0,pos.y)*smoothstep(1.0,.82,h);
  return vec2f(body,h);
}
// Sun-lit edges: forward scatter (silver lining, strongest looking toward the sun through thin cloud), fading out as the sun sets.
fn silver(dir:vec3f,thin:f32,sunY:f32)->vec3f {
  let day=smoothstep(-.1,.25,sunY);
  return c.sunCol.rgb*pow(max(dot(dir,c.sun.xyz),0.0),4.0)*(.4+1.4*thin)*day;
}
const NS=${tier(high).steps};
const NF=${FUNNEL_STEPS};
@fragment fn fs(v:V)->@location(0) vec4f {
  // Tier crossfade (c.fog.w = High weight 0..1): complementary screen-door dither so the two tiers swap without a pop.
  let tierPick=fract(52.9829189*fract(dot(v.clip.xy,vec2f(.06711056,.00583715))));
  ${high?'if(tierPick>=c.fog.w){discard;}':'if(tierPick<c.fog.w){discard;}'}
  let t=c.up.w;let night=1.0-c.look.w;
  let dir=normalize(c.look.xyz+c.right.xyz*v.ndc.x*.55*c.right.w+c.up.xyz*v.ndc.y*.55);
  let game=c.tint.w>.5;
  let grade=select(mix(vec3f(1.0),vec3f(.2,.27,.5),night),mix(vec3f(1.0),c.tint.rgb,.6),game);
  let fog=select(mix(vec3f(.08,.15,.20),vec3f(.008,.016,.045),night),c.fog.rgb,game);
  // Linearise the scene depth (same projection as the terrain shader) into distance along this ray.
  let d=textureLoad(sceneDepth,vec2i(v.clip.xy),0);
  var sceneDist=1e9;
  if(d<1.0){sceneDist=c.near.x*c.eye.w/(c.eye.w-d*(c.eye.w-c.near.x))/max(dot(dir,c.look.xyz),.05);}
  // Sheet slab extent.
  var s0=0.0;var s1=0.0;var ns=0;var sEdge=1.0;var capped=false;var sFull=0.0;var live=true;
  let ya=c.cloud.z-THICK*.5-DOWN;let yb=c.cloud.z+THICK*.5+UP;
  // Curved layer (a march cut by the span cap fades out instead of ending hard): inside the outer shell and outside the inner one, first contiguous piece along the ray.
  // Looking level or down, the inner limb uses the nominal base: the downward billows (DOWN) would put a low eye inside the slab and cut the sheet at a hard line below it.
  let O=shellRoots(c.eye.y,dir.y,yb);let I=shellRoots(c.eye.y,dir.y,ya+DOWN*(1.0-smoothstep(0.0,.12,dir.y)));
  let G=shellRoots(c.eye.y,dir.y,0.0);let gHit=c.eye.y>0.0&&G.x>0.0&&G.x<=G.y;
  s0=max(O.x,0.0);sFull=select(O.y,min(O.y,G.x),gHit);live=O.x<=O.y;
  // A ray that leaves through the base and re-enters farther out crosses two cloud pieces (near sheet, far horizon bank): both are marched, sharing the step budget, so nothing is skipped between them.
  var b0=0.0;var b1=0.0;
  if(I.x<=I.y){
    if(I.x>s0){
      if(I.y<sFull&&I.y>I.x){b0=I.y;b1=sFull;}
      sFull=min(sFull,I.x);
    }else if(I.y>s0){s0=I.y;}
  }
  live=live&&sFull>s0;
  // A ray that reaches the sea-level sphere ends there: the far-side layer behind the planet is never visible.
  if(gHit){live=live&&s0<G.x;}
  let sCap=s0+max(${tier(high).minSpan.toFixed(1)},.3*s0);s1=min(sFull,sCap);
  if(sceneDist<1e8){sEdge=smoothstep(0.0,350.0,sceneDist-s0);s1=min(s1,sceneDist);}
  capped=sFull>sCap&&s1==sCap;let cutK=smoothstep(0.0,.5,(sFull-sCap)/max(sCap-s0,1.0));
  var nA=0;
  if(live&&s1>s0&&sEdge>0.0&&s0<1e8){ns=NS;nA=NS;}
  if(ns>0&&b1>b0&&sceneDist>b0){ns=NS;nA=clamp(i32(round(f32(NS)*(s1-s0)/max((s1-s0)+(b1-b0),1.0))),NS/4,NS*3/4);b1=min(b1,sceneDist);} else {b1=b0;}
  // Funnel cylinder-and-height extent.
  var f0=0.0;var f1=1e9;var nf=NF;var fEdge=1.0;
  let oc=shellFwd(vec3f(c.cloud.x,0.0,c.cloud.y));let o=-oc.xz;let dxz=dir.xz;
  let R=${Math.max(F.topRadius,F.skirtRadius).toFixed(1)}*1.05;
  let qa=dot(dxz,dxz);let qb=dot(o,dxz);let qk=dot(o,o)-R*R;
  if(qa>1e-8){
    let disc=qb*qb-qa*qk;
    if(disc<0.0){nf=0;} else {let sq=sqrt(disc);f0=max(0.0,(-qb-sq)/qa);f1=(-qb+sq)/qa;}
  } else if(qk>0.0){nf=0;}
  if(abs(dir.y)>1e-4){
    let ta=(SEA-120.0+oc.y)/dir.y;let tb=(TOP+120.0+oc.y)/dir.y;
    f0=max(f0,min(ta,tb));f1=min(f1,max(ta,tb));
  } else if(SEA+oc.y-120.0>0.0||TOP+oc.y+120.0<0.0){nf=0;}
  // Far from the funnel on a curved planet its axis tilts by d/R, so the vertical cylinder above misses it: bound it with a sphere in the render frame instead.
  if(length(oc.xz)>6000.0){
    let mid=.5*(SEA+TOP);let sc=shellFwd(vec3f(c.cloud.x,mid,c.cloud.y));
    let sr=sqrt(pow(.5*(TOP-SEA)+120.0,2.0)+R*R);let so=-sc;
    let sb=dot(so,dir);let sd=sb*sb-(dot(so,so)-sr*sr);
    nf=NF;f0=0.0;f1=1e9;
    if(sd<0.0){nf=0;}else{let sq2=sqrt(sd);f0=max(0.0,-sb-sq2);f1=-sb+sq2;}
  }
  if(sceneDist<1e8){fEdge=smoothstep(0.0,300.0,sceneDist-f0);f1=min(f1,sceneDist);}
  if(f1<=f0||fEdge<=0.0){nf=0;}
  if(ns==0&&nf==0){discard;}
  let Ls=s1-s0;let ss=Ls/f32(max(nA,1));let ssB=(b1-b0)/f32(max(NS-nA,1));let fstep=(f1-f0)/f32(NF);
  // Interleaved-gradient jitter alone leaves a visible diagonal hatch on grazing rays; a white-noise term turns it into grain.
  let sJit=fract(52.9829189*fract(dot(v.clip.xy,vec2f(.06711056,.00583715)))+hash(v.clip.xy+vec2f(3.7,9.1)));
  let fJit=.3*hash(v.clip.xy);
  let fDist=length(c.eye.xyz-vec3f(c.cloud.x,(BASE+TOP)*.5,c.cloud.y));
  let fWeight=(1.0-smoothstep(${F.fadeStart.toFixed(1)},${F.fadeEnd.toFixed(1)},fDist))*.95*fEdge;
  let slabFade=smoothstep(240.0,520.0,abs(c.eye.y-c.cloud.z));
  var trans=1.0;var light=vec3f(0);
  var i=0;var j=0;
  for(var n=0;n<NS+NF;n++){
    if(i>=ns&&j>=nf){break;}
    let ts=select(b0+ssB*(f32(i-nA)+sJit),s0+ss*(f32(i)+sJit),i<nA);let tf=f0+fstep*(f32(j)+fJit);
    if(i<ns&&(j>=nf||ts<=tf)){
      i++;
      let rel=dir*ts;let pos=worldAt(rel);
      let s=sheetDensity(pos,t);
      if(s.x<=.001){continue;}
      let hf=s.z;
      let tail=select(1.0,1.0-cutK*smoothstep(.55,1.0,(ts-s0)/Ls),capped&&i<=nA);
      let dd=ts-s0*c.bend.y;
      let nearFade=smoothstep(350.0,950.0,ts);
      let w=(1.0-smoothstep(30000.0,c.cloud.w,dd))*.96*sEdge*tail*nearFade*slabFade;
      let absorb=(1.0-exp(-s.x*select(ssB,ss,i<=nA)*.008*(1.0+${FAR_ABSORB}*c.sunCol.w)))*w;
      ${high?HIGH_TAP:'let shade=1.0;'}
      let lit=mix(.62,1.0,hf)*mix(.75,1.0,s.y)*(.7+.3*trans)*shade*mix(1.0,${1-WEATHER_LOOK.dim},s.w)*(1.0-${WEATHER.space.dim*.5}*c.near.w*s.w);
      let sunY=dot(upAt(rel),c.sun.xyz);
      let day=smoothstep(-.1,.25,sunY);
      let under=select(vec3f(.55,.60,.70),c.cloud2.rgb,game);
      let lite=mix(vec3f(.98,.97,.95),c.sunCol.rgb,.5*(1.0-smoothstep(.2,.9,c.sun.w)));
      let tone=mix(under,lite,lit)*lit*mix(.55,1.0,day)*(1.0+.3*hf*day)+vec3f(.18,.1,.1)*(1.0-s.y)*lit+silver(dir,1.0-smoothstep(0.0,.6,s.x),sunY)*hf;
      light+=trans*absorb*mix(tone*grade,fog,clamp(dd/150000.0,0.0,.93));trans*=1.0-absorb;
    } else {
      j++;
      let pos=worldAt(dir*tf);
      let s=funnelDensity(pos,t);
      if(s.x<=.001){continue;}
      let absorb=(1.0-exp(-s.x*fstep*.004))*fWeight;
      let lit=mix(.32,1.0,pow(s.y,.7))*(.6+.4*trans);
      let tone=mix(vec3f(.5,.52,.6),vec3f(.98,.96,.94),lit)*lit+vec3f(.2,.08,.06)*(1.0-s.y)*lit+silver(dir,.5,c.sun.w)*.5;
      light+=trans*absorb*mix(tone*grade,fog,clamp(fDist/200000.0,0.0,.9));trans*=1.0-absorb;
    }
    if(trans<.01){break;}
  }
  let alpha=1.0-trans;
  if(alpha<.01){discard;}
  return vec4f(min(light/alpha,vec3f(1.0)),alpha);
}`;
export const cloudShader=build(false);
export const cloudShaderHigh=build(true);
export const funnelShader=cloudShader;

// Tileable 64^3 RG8 noise (r: broad puffs, g: fine detail), baked once on the CPU: value noise on a wrapped lattice, 3 octaves.
export const CLOUD_NOISE_SIZE=64;
export function bakeCloudNoise(size=CLOUD_NOISE_SIZE) {
  const hash=(x,y,z,s)=>{let h=Math.imul(x,374761393)^Math.imul(y,668265263)^Math.imul(z,2147483647)^Math.imul(s,1274126177);h=Math.imul(h^h>>>13,1274126177);return((h^h>>>16)>>>0)/4294967296;};
  const smooth=f=>f*f*(3-2*f);
  const lattice=(x,y,z,cells,seed)=>{
    const [fx,fy,fz]=[x*cells,y*cells,z*cells],[ix,iy,iz]=[Math.floor(fx),Math.floor(fy),Math.floor(fz)];
    const [sx,sy,sz]=[smooth(fx-ix),smooth(fy-iy),smooth(fz-iz)],h=(a,b,c)=>hash((ix+a)%cells,(iy+b)%cells,(iz+c)%cells,seed);
    const lerp=(a,b,t)=>a+(b-a)*t;
    return lerp(lerp(lerp(h(0,0,0),h(1,0,0),sx),lerp(h(0,1,0),h(1,1,0),sx),sy),lerp(lerp(h(0,0,1),h(1,0,1),sx),lerp(h(0,1,1),h(1,1,1),sx),sy),sz);
  };
  const out=new Uint8Array(size*size*size*2);
  for(let z=0,o=0;z<size;z++)for(let y=0;y<size;y++)for(let x=0;x<size;x++,o+=2){
    const p=[x/size,y/size,z/size];
    out[o]=Math.round(255*(.55*lattice(...p,4,1)+.3*lattice(...p,8,2)+.15*lattice(...p,16,3)));
    out[o+1]=Math.round(255*(.6*lattice(...p,16,4)+.4*lattice(...p,32,5)));
  }
  return out;
}

/** Cloud quality: 'auto' (unset) is High when it built, unless the guard saw sustained slow frames; an explicit choice always wins. */
export const resolveCloudQuality=(setting,{highFailed=false,slow=false}={})=>setting==='high'?!highFailed:setting==='standard'?false:!highFailed&&!slow;
/** GPU land/ocean mask for the cloud flow; re-baked only when the planet's continent rects change. */
export class CloudMask {
  constructor(device) {
    this.device=device;this.key='';
    this.texture=device.createTexture({size:[MASK.w,MASK.h],format:'rgba8unorm',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
    this.view=this.texture.createView();
    this.sampler=device.createSampler({magFilter:'linear',minFilter:'linear',addressModeU:'repeat',addressModeV:'clamp-to-edge'});
  }
  update(rects) {
    const key=JSON.stringify(rects);
    if(key===this.key)return;
    this.key=key;
    // The bake is a pure function of the rects and costs ~30 ms, so every CloudMask (one per body, rebuilt per session) shares it.
    const m=this.mask=MASK_BAKES.get(key)??(MASK_BAKES.set(key,bakeLandMask(createRegistry(defaultManifest(undefined,rects)))),MASK_BAKES.get(key));
    this.device.queue.writeTexture({texture:this.texture},m.data,{bytesPerRow:m.w*4},[m.w,m.h]);
  }
}
const MASK_BAKES=new Map();
export class SlowFrameGuard {
  constructor(limitMs=30,windowMs=3000) {Object.assign(this,{limitMs,windowMs,sum:0,n:0,span:0});}
  /** Feed frame deltas (ms); returns true once a full window averaged over the limit. Deltas over 250 ms (tab pauses) are ignored. */
  push(dt) {
    if(!(dt>0)||dt>250)return false;
    this.sum+=dt;this.n++;this.span+=dt;
    if(this.span<this.windowMs)return false;
    const bad=this.sum/this.n>this.limitMs;this.sum=this.n=this.span=0;return bad;
  }
}