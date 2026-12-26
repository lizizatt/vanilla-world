import {test} from 'node:test';
import assert from 'node:assert/strict';
import {TerrainStream,minimapCatalog,resizeRgba,terrainMips,TERRAIN_CACHE_LIMIT} from './terrain-stream.js';
import {WorldRenderer,terrainEdgeMask} from './world-renderer.js';

test('a replaced horizon index releases the old GPU allocation',()=>{
  const renderer=Object.create(WorldRenderer.prototype),next={};let destroyed=0;
  Object.assign(renderer,{manifest:{},indices:new Map([[0,{destroy(){destroyed++;}}]]),buffer:()=>next});
  const old=globalThis.GPUBufferUsage;globalThis.GPUBufferUsage={INDEX:1};
  try{renderer.event({event:'horizon-index',region:0,indices:new Uint32Array([0])});}
  finally{if(old===undefined)delete globalThis.GPUBufferUsage;else globalThis.GPUBufferUsage=old;}
  assert.equal(destroyed,1);assert.equal(renderer.indices.get(0),next);
});

test('initial worker geometry waits for manifest and atlas configuration without dropping events',()=>{
  const renderer=Object.create(WorldRenderer.prototype);
  renderer.pendingEvents=[];
  const event={event:'detail',tiles:[{index:0}],removed:[],seams:[]};
  renderer.event(event);
  assert.equal(renderer.pendingEvents[0],event);
  const replayed=[];
  renderer.device={createTexture:()=>({})};renderer.water=[];renderer.drawable=()=>({});
  renderer.event=data=>replayed.push(data);
  const old=globalThis.GPUTextureUsage;globalThis.GPUTextureUsage={TEXTURE_BINDING:1,COPY_DST:2};
  try{renderer.configure({regions:[{}],ocean:[0,0,1,1],sea_level:0});}
  finally{if(old===undefined)delete globalThis.GPUTextureUsage;else globalThis.GPUTextureUsage=old;}
  assert.deepEqual(replayed,[event]);assert.equal(renderer.pendingEvents.length,0);
});

test('only exposed detail boundaries fade; adjacent terrain and other continents do not',()=>{
  const tile={region:0,x:20,y:30};
  assert.equal(terrainEdgeMask(tile,[tile]),15);
  assert.equal(terrainEdgeMask(tile,[tile,{region:0,x:21,y:30},{region:0,x:20,y:29}]),9);
  assert.equal(terrainEdgeMask(tile,[{region:1,x:21,y:30}]),15);
});

test('scene and craft batches validate paths and prepare invariant draw state once',()=>{
  const renderer=Object.create(WorldRenderer.prototype),pipelines=[];
  renderer.scenePipeline=batch=>{const pipeline={blend:batch.blend};pipelines.push(pipeline);return pipeline;};
  const input=[{texture:'Textures/Test.BLP',blend:'opaque',indexCount:3},
    {texture:null,blend:'alpha',indexCount:6},{texture:'leaf.blp',blend:'cutout',indexCount:9}];
  const prepared=renderer.prepareBatches(input);
  assert.deepEqual(prepared.map(b=>b.texture),['textures\\test.blp',null,'leaf.blp']);
  assert.deepEqual(prepared.map(b=>b.transparent),[false,true,false]);
  assert.deepEqual(prepared.map(b=>b.indexCount),[3,6,9]);
  assert.equal(prepared[0].pipeline,pipelines[0]);
  assert.equal(input[0].texture,'Textures/Test.BLP');
  assert.throws(()=>renderer.prepareBatches([{texture:'..\\outside.blp'}]));
  assert.equal(pipelines.length,3);
});

test('terrain bundles preserve draws and refresh on residency, order and material changes',()=>{
  const renderer=Object.create(WorldRenderer.prototype),executed=[];
  Object.assign(renderer,{format:'bgra8unorm',pipeline:'terrain',splatPipeline:'splat',lakePipeline:'lake',
    indices:new Map([[0,'horizon-indices']]),terrainBundleBuilds:0});
  renderer.device={createRenderBundleEncoder:descriptor=>{
    assert.deepEqual(descriptor,{colorFormats:['bgra8unorm'],depthStencilFormat:'depth24plus'});
    const calls=[],encoder={finish:()=>calls};
    for(const name of ['setPipeline','setBindGroup','setVertexBuffer','setIndexBuffer','draw','drawIndexed'])
      encoder[name]=(...args)=>calls.push([name,...args]);
    return encoder;
  }};
  const pass={executeBundles:bundles=>executed.push(bundles[0])};
  const horizon={region:0,group:'far',buffer:'far-vertices',offset:0};
  const detail={group:'near',buffer:'near-vertices',offset:256,count:6};
  renderer.drawTerrain(pass,[horizon,detail]);
  assert.deepEqual(executed[0],[
    ['setPipeline','terrain'],['setBindGroup',0,'far',[0]],['setVertexBuffer',0,'far-vertices'],
    ['setIndexBuffer','horizon-indices','uint32'],['drawIndexed',3072],
    ['setBindGroup',0,'near',[256]],['setVertexBuffer',0,'near-vertices'],['draw',6,1,0],['setPipeline','splat'],
    ['setPipeline','lake'],['setBindGroup',0,'far',[0]],['setVertexBuffer',0,'far-vertices'],
    ['setIndexBuffer','horizon-indices','uint32'],['drawIndexed',3072],
    ['setBindGroup',0,'near',[256]],['setVertexBuffer',0,'near-vertices'],['draw',6,1,0],
  ]);
  renderer.drawTerrain(pass,[horizon,detail]);
  assert.equal(executed[1],executed[0]);assert.equal(renderer.terrainBundleBuilds,1);
  detail.material={group:'layers',vertices:'layer-vertices',indices:'layer-indices',count:12};
  renderer.drawTerrain(pass,[horizon,detail]);
  assert.deepEqual(executed[2].slice(-12,-8),[
    ['setBindGroup',0,'layers',[256]],['setVertexBuffer',0,'layer-vertices'],
    ['setIndexBuffer','layer-indices','uint32'],['drawIndexed',12],
  ]);
  // Inland liquid is drawn translucent after the beds for every tile; a tile with a splat bed leaves the opaque pass.
  const splatAt=executed[2].findIndex(c=>c[1]==='splat');
  assert(!executed[2].slice(0,splatAt).some(c=>c[0]==='setVertexBuffer'&&c[1]==='near-vertices'));
  assert.deepEqual(executed[2].slice(-8,-7),[['setPipeline','lake']]);
  delete detail.material;
  detail.offset=0;horizon.offset=256;
  renderer.drawTerrain(pass,[detail,horizon]);
  assert.equal(renderer.terrainBundleBuilds,3);
  assert.deepEqual(executed[3][1],['setBindGroup',0,'near',[0]]);
  renderer.drawTerrain(pass,[detail]);
  assert.equal(renderer.terrainBundleBuilds,4);
  assert(!executed[4].some(call=>call[0]==='drawIndexed'&&call[1]===3072));
});

test('opaque bundles track live resources and offsets without freezing transparent order',()=>{
  const renderer=Object.create(WorldRenderer.prototype);
  const encoder=()=>{
    const calls=[],value={calls,finish:()=>calls,executeBundles:bundles=>calls.push(...bundles.flat())};
    for(const name of ['setPipeline','setBindGroup','setVertexBuffer','setIndexBuffer','drawIndexed'])
      value[name]=(...args)=>calls.push([name,...args]);
    return value;
  };
  Object.assign(renderer,{format:'bgra8unorm',sceneBundleBuilds:0,device:{createRenderBundleEncoder:encoder}});
  const draw=(id,transparent=false)=>({asset:{vertices:`v${id}`,indices:`i${id}`},
    batch:{transparent,indexCount:3,firstIndex:id},item:{group:`g${id}`,offset:id*256},pipeline:`p${id}`});
  const a=draw(0),b=draw(1),near=draw(2,true),far=draw(3,true);
  const render=draws=>{const pass=encoder();renderer.drawScene(pass,draws);return pass.calls.filter(c=>c[0]==='drawIndexed').map(c=>c[3]);};
  assert.deepEqual(render([a,b,far,near]),[0,1,3,2]);
  assert.deepEqual(render([{...a},{...b},near,far]),[0,1,2,3]);
  assert.equal(renderer.sceneBundleBuilds,1);
  a.item.offset=1024;render([a,b,near,far]);
  assert.equal(renderer.sceneBundleBuilds,2);
  a.asset={vertices:'replacement',indices:'replacement-indices'};render([a,b,near,far]);
  assert.equal(renderer.sceneBundleBuilds,3);
  a.item={group:'new-texture',offset:1024};render([a,b,near,far]);
  assert.equal(renderer.sceneBundleBuilds,4);
  assert.deepEqual(render([b,a,near,far]),[1,0,2,3]);
  assert.equal(renderer.sceneBundleBuilds,5);
  assert.deepEqual(render([near,far]),[2,3]);
  assert.equal(renderer.sceneBundleBuilds,6);
  assert.deepEqual(render([]),[]);
  assert.equal(renderer.sceneBundleBuilds,6);
});

test('resource-only scene updates preserve instance caches, replace resources and require full region transitions',()=>{
  const renderer=Object.create(WorldRenderer.prototype);
  const resource=()=>({destroyed:0,destroy(){this.destroyed++;}});
  const vertices=resource(),indices=resource(),skin=resource(),instance={id:'actor',key:'model',rendered:{matrix:[]},drawItems:[]};
  Object.assign(renderer,{manifest:{},sceneRegion:0,instances:[instance],
    assets:new Map([['model',{vertices,indices}]]),textures:new Map([['skin',skin]]),
    items:new Map([['batch',{id:'actor',key:'model'}]]),
    buffer:resource,texture:resource,prepareBatches:batches=>batches});
  const delta={event:'scene',region:0,removedAssets:[],removedTextures:[],assets:[],textures:[]};
  const list=renderer.instances,cached=instance.rendered;
  const old=globalThis.GPUBufferUsage;globalThis.GPUBufferUsage={VERTEX:1,INDEX:2};
  try{
    renderer.event({...delta,assets:[{key:'model',vertices:new Float32Array(12),indices:new Uint32Array([0]),batches:[]}],
      textures:[{key:'skin',width:1,height:1,rgba:new Uint8Array(4)}]});
    assert.equal(renderer.instances,list);assert.equal(renderer.instances[0],instance);
    assert.equal(instance.rendered,cached);assert.equal(renderer.items.size,1);
    assert.equal(vertices.destroyed,1);assert.equal(indices.destroyed,1);assert.equal(skin.destroyed,1);
    const replacement=renderer.assets.get('model');
    assert.throws(()=>renderer.event({...delta,region:1,removedAssets:['model']}),/region changed without instances/);
    assert.equal(renderer.assets.get('model'),replacement);assert.equal(replacement.vertices.destroyed,0);
    assert.throws(()=>renderer.event({...delta,instances:null}),/Invalid scene instances/);
    renderer.event({...delta,removedAssets:['model']});
    assert.equal(renderer.instances,list);assert.equal(renderer.items.size,0);
    assert.equal(replacement.vertices.destroyed,1);
    renderer.event({...delta,region:1,instances:[]});
    assert.deepEqual(renderer.instances,[]);assert.equal(renderer.sceneRegion,1);
  } finally{if(old===undefined)delete globalThis.GPUBufferUsage;else globalThis.GPUBufferUsage=old;}
});

test('ordered scene deltas preserve nearest-first order and cached identities while updating and removing instances',()=>{
  const renderer=Object.create(WorldRenderer.prototype);
  const a={id:'a',key:'model',matrix:[1],rendered:{matrix:[]}},b={id:'b',key:'model',matrix:[2]};
  Object.assign(renderer,{manifest:{},sceneRegion:0,instances:[a,b],
    assets:new Map([['model',{}]]),textures:new Map(),
    items:new Map([['a',{id:'a',key:'model'}],['b',{id:'b',key:'model'}]])});
  const delta={event:'scene',region:0,removedAssets:[],removedTextures:[],assets:[],textures:[],instances:[]};
  renderer.event({...delta,instanceOrder:['b','a']});
  assert.deepEqual(renderer.instances,[b,a]);assert.equal(renderer.instances[1],a);
  assert.equal(renderer.instances[1].rendered,a.rendered);
  const replacement={...b,matrix:[3]};
  renderer.event({...delta,instances:[replacement],instanceOrder:['b','a']});
  assert.equal(renderer.instances[0],replacement);assert.equal(renderer.instances[1],a);
  const list=renderer.instances;
  for(const malformed of [
    {instanceOrder:['absent']},{instanceOrder:['a','a']},{instanceOrder:[1]},
    {instanceOrder:['a'],instances:[{id:undefined}]},
    {instanceOrder:['a'],instances:[a,a]},{instanceOrder:['a'],instances:[b]},
    {instanceOrder:['a'],instances:undefined},{instanceOrder:null},
    {region:1,instanceOrder:['a']},
  ]){
    assert.throws(()=>renderer.event({...delta,...malformed,removedAssets:['model']}),/scene instance/);
    assert.equal(renderer.instances,list);assert.equal(renderer.items.size,2);assert(renderer.assets.has('model'));
  }
  renderer.event({...delta,instanceOrder:['a']});
  assert.deepEqual(renderer.instances,[a]);assert.equal(renderer.items.has('b'),false);
  renderer.event({...delta,instanceOrder:[]});
  assert.deepEqual(renderer.instances,[]);assert.equal(renderer.items.size,0);
  renderer.event({...delta,region:1,instanceOrder:['a'],instances:[{...a,matrix:[4]}]});
  assert.equal(renderer.sceneRegion,1);assert.deepEqual(renderer.instances[0].matrix,[4]);
});

test('authored gamma bytes are averaged, not sRGB-decoded, and complete mips retain color',()=>{
  const rgba=new Uint8Array([0,40,200,255,100,60,100,255,200,80,0,255,100,20,100,255]);
  assert.deepEqual([...resizeRgba(2,2,rgba,1)],[100,50,100,255]);
  const mips=terrainMips({width:2,height:2,rgba});
  assert.deepEqual(mips.map(m=>m.length),[262144,65536,16384,4096,1024,256,64,16,4]);
  assert.deepEqual([...mips.at(-1)],[100,50,100,255]);
  assert.throws(()=>resizeRgba(2,2,new Uint8Array(3),1),/Invalid/);
});

test('real minimap naming preserves source x/y and rejects path injection',()=>{
  const bytes=new TextEncoder().encode('dir: Azeroth\r\nAzeroth\\map32_48.blp\tea283abc0bf9637c3fad5e840a65b38b.blp\r\n');
  assert.equal(minimapCatalog(bytes).get('azeroth\\map32_48.blp'),'textures\\Minimap\\ea283abc0bf9637c3fad5e840a65b38b.blp');
  assert.throws(()=>minimapCatalog(new TextEncoder().encode('Azeroth\\map1_2.blp\t..\\bad.blp')),/Invalid/);
});

function fixture(paths=['a.blp']) {
  let freed=false;
  return {paths:()=>JSON.stringify(paths),vertices:()=>new Float32Array(13*3),indices:()=>new Uint32Array([0,1,2]),
    masks:()=>new Uint8Array(16384),free(){freed=true;},get freed(){return freed;}};
}
test('material extraction yields between buffers and publishes only a complete tile',async()=>{
  const stream=new TerrainStream({}, {}, ()=>{}),reference=new TerrainStream({}, {}, ()=>{});
  const material=fixture(),steps=[];let reads=0;
  for(const name of ['vertices','indices','masks']){
    const original=material[name];material[name]=()=>{reads++;return original();};
  }
  stream.yieldMaterial=async()=>{steps.push(reads);};
  const work=stream.prepareTile(0,material);
  assert.equal(reads,0);assert.equal(stream.tiles.size,0);assert.equal(material.freed,false);
  await work;reference.setTile(0,fixture());
  assert.deepEqual(steps,[0,1,2,3]);
  assert.deepEqual(stream.tiles.get(0),reference.tiles.get(0));
  assert.equal(material.freed,true);assert.equal(stream.preparing.size,0);
});
test('removed or cleared material jobs free their handles without resurrecting tiles',async()=>{
  for(const clear of [false,true]){
    const stream=new TerrainStream({}, {}, ()=>{}),material=fixture();
    let resume;stream.yieldMaterial=()=>new Promise(resolve=>{resume=resolve;});
    const work=stream.prepareTile(0,material);
    if(clear)stream.clear();else stream.removeTile(0);
    resume();await work;
    assert.equal(stream.tiles.size,0);assert.equal(stream.preparing.size,0);assert(material.freed);
  }
});
test('authored material construction is bounded and finishes before any buffer is extracted',async()=>{
  const stream=new TerrainStream({}, {}, ()=>{}),material=fixture();
  let built=0,last=0,yields=0;
  stream.yieldMaterial=async()=>{
    assert(built-last<=16);last=built;yields++;
    assert.equal(stream.tiles.size,0);
  };
  const paths=material.paths;material.paths=()=>{assert.equal(built,35);return paths();};
  await stream.prepareTile(0,material,()=>++built===35);
  assert(yields>=7);assert(material.freed);assert(stream.tiles.has(0));
});
test('cancelling or failing construction never publishes a partial material',async()=>{
  for(const fail of [false,true]){
    const stream=new TerrainStream({}, {}, ()=>{}),material=fixture();let steps=0;
    stream.yieldMaterial=async()=>{if(steps&&!fail)stream.removeTile(0);};
    const work=stream.prepareTile(0,material,()=>{
      steps++;if(fail)throw Error('Broken chunk');return false;
    });
    if(fail)await assert.rejects(work,/Broken chunk/);else await work;
    assert(steps>0&&steps<=16);assert(material.freed);
    assert.equal(stream.tiles.size,0);assert.equal(stream.preparing.size,0);
  }
});
test('a failed asynchronous material extraction preserves the prior tile and rejects explicitly',async()=>{
  const stream=new TerrainStream({}, {}, ()=>{}),material=fixture();
  stream.setTile(0,fixture());const previous=stream.tiles.get(0);
  stream.yieldMaterial=async()=>{};material.masks=()=>{throw Error('Broken masks');};
  await assert.rejects(stream.prepareTile(0,material),/Broken masks/);
  assert.equal(stream.tiles.get(0),previous);assert(material.freed);
});
class Texture {
  metadata(){return '{"width":1,"height":1}';}rgba(){return new Uint8Array([11,23,57,255]);}free(){}
}
test('deferred optional minimaps retry successfully without losing coverage or reporting corruption',async()=>{
  let deferred=true;const messages=[];
  const stream=new TerrainStream({read:async(path,options)=>{
    assert.equal(options.background,true);
    if(deferred)throw Object.assign(Error('foreground queued'),{code:'DEFERRED'});
    return new Uint8Array(1);
  }},{SceneTexture:Texture},message=>messages.push(message));
  stream.manifest={regions:[{map:'Kalimdor'}]};
  stream.catalog=new Map([['kalimdor\\map1_1.blp','mapped.blp']]);
  stream.addHorizon(0,1,1);
  assert.equal(await stream.pump(),true);
  assert.equal(stream.snapshot().farPending,1);assert.deepEqual(stream.snapshot().errors,[]);
  deferred=false;await stream.pump();
  assert.equal(stream.snapshot().minimaps,1);assert.equal(stream.snapshot().farPending,0);
  assert.deepEqual(stream.snapshot().errors,[]);
  assert.equal(messages[0].event,'horizon-material');
});
test('absent optional minimap mappings are notices; failed mapped textures stay actionable errors',async()=>{
  const stream=new TerrainStream({read:async()=>{throw Error('corrupt mapped image');}},
    {SceneTexture:Texture},()=>{});
  stream.manifest={regions:[{map:'Kalimdor'}]};
  stream.catalog=new Map([['kalimdor\\map1_1.blp','mapped.blp']]);
  stream.addHorizon(0,0,0);stream.addHorizon(0,1,1);
  await stream.pump();await stream.pump();
  assert.deepEqual(stream.snapshot().missingMinimaps,['Kalimdor 0,0']);
  assert.equal(stream.snapshot().errors.length,1);
  assert.match(stream.snapshot().errors[0],/corrupt mapped image/);
  await stream.retry();
  assert.deepEqual(stream.snapshot().missingMinimaps,[]);
  await stream.pump();assert.equal(stream.snapshot().missingMinimaps.length,1);
  stream.clear();assert.deepEqual(stream.snapshot().missingMinimaps,[]);
});
test('untextured layers use built-in mips without archive reads, alone or with authored textures',async()=>{
  const messages=[],reads=[],stream=new TerrainStream({read:async path=>{reads.push(path);return new Uint8Array(1);}},
    {SceneTexture:Texture},(message,transfers)=>messages.push(structuredClone(message,{transfer:transfers})));
  stream.setTile(0,fixture(['']));
  assert.equal(await stream.pump(),false);
  assert.deepEqual(reads,[]);
  const builtIn=messages[0].layers[0].mips;
  assert.deepEqual(builtIn.map(mip=>mip.length),[262144,65536,16384,4096,1024,256,64,16,4]);
  assert.deepEqual([...builtIn.at(-1)],[161,150,102,255]);

  stream.setTile(1,fixture(['a.blp','']));
  assert.equal(await stream.pump(),true);
  assert.equal(messages.length,1);
  assert.equal(await stream.pump(),false);
  assert.deepEqual(reads,['a.blp']);
  assert.deepEqual(messages[1].layers[1].mips,builtIn);
  assert.deepEqual(stream.snapshot().errors,[]);
});

test('one read per pump, shared cache, transferable copies, eviction and reload are bounded',async()=>{
  let reads=0;
  const messages=[],stream=new TerrainStream({read:async()=>{reads++;return new Uint8Array(1);}},
    {SceneTexture:Texture},(message,transfers)=>messages.push(structuredClone(message,{transfer:transfers})));
  const material=fixture(['a.blp','b.blp']);stream.setTile(1,material);
  assert(material.freed);
  assert.equal(await stream.pump(),true);assert.equal(messages.length,0);assert.equal(reads,1);
  assert.equal(await stream.pump(),false);assert.equal(messages.length,1);
  assert.deepEqual([...messages[0].layers[0].mips.at(-1)],[11,23,57,255]);
  stream.removeTile(1);stream.setTile(1,fixture(['a.blp','b.blp']));
  await stream.pump();await stream.pump();
  assert.equal(reads,2);assert.equal(messages.length,2);
  for(let i=0;i<TERRAIN_CACHE_LIMIT+3;i++){
    stream.removeTile(1);stream.setTile(1,fixture([`unique${i}.blp`]));await stream.pump();
  }
  const snap=stream.snapshot();
  assert(snap.cache<=TERRAIN_CACHE_LIMIT&&snap.cache>TERRAIN_CACHE_LIMIT*.85);
  assert(snap.bytes<=snap.limit&&snap.evictions>0);
  stream.setBudget(10*349524);assert(stream.snapshot().cache<=10);
  stream.clear();assert.equal(stream.snapshot().bytes,0);
});
test('late reads cannot resurrect evicted tiles and errors stay explicit',async()=>{
  let resolve;
  const messages=[],stream=new TerrainStream({read:()=>new Promise(r=>resolve=r)},{SceneTexture:Texture},
    message=>messages.push(message));
  stream.setTile(2,fixture());const pending=stream.pump();
  stream.removeTile(2);resolve(new Uint8Array(1));await pending;
  assert.equal(messages.length,0);
  stream.source={read:async()=>{throw Error('missing local BLP');}};
  stream.setTile(3,fixture(['missing.blp']));assert.equal(await stream.pump(),false);
  assert.match(stream.snapshot().errors[0],/missing.blp: missing local BLP/);
  assert.equal(messages.length,0);
});

test('source reset cancels an in-flight material read without publishing or requesting an idle continuation',async()=>{
  let resolve,shouldDefer;
  const messages=[],stream=new TerrainStream({read:(_path,options)=>{shouldDefer=options.shouldDefer;return new Promise(r=>resolve=r);}},{SceneTexture:Texture},
    message=>messages.push(message));
  stream.setTile(0,fixture());const pending=stream.pump();
  assert.equal(shouldDefer(),false);stream.clear();assert.equal(shouldDefer(),true);resolve(new Uint8Array(1));
  assert.equal(await pending,undefined);assert.equal(messages.length,0);
  assert.equal(stream.tiles.size,0);assert.equal(stream.snapshot().cache,0);
});

test('a late minimap catalog cannot repopulate a demoted terrain stream',async()=>{
  let resolve,shouldDefer;
  const stream=new TerrainStream({read:(_path,options)=>{
    shouldDefer=options.shouldDefer;return new Promise(done=>resolve=done);
  }},{},()=>{});
  const pending=stream.init({});
  assert.equal(shouldDefer(),false);stream.clear();assert.equal(shouldDefer(),true);
  resolve(new TextEncoder().encode('bad stale catalog'));await pending;
  assert.equal(stream.catalog,undefined);assert.equal(stream.errors.size,0);
});

test('failed material extraction frees its handle without replacing the previous ready-to-load tile',()=>{
  const stream=new TerrainStream({}, {}, ()=>{});
  stream.setTile(0,fixture());const previous=stream.tiles.get(0),invalid=fixture();
  invalid.indices=()=>{throw Error('Invalid material indices');};
  assert.throws(()=>stream.setTile(0,invalid),/Invalid material indices/);
  assert(invalid.freed);assert.equal(stream.tiles.get(0),previous);
});
