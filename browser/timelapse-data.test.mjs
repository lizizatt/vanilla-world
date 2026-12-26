import test from 'node:test';
import assert from 'node:assert/strict';
import {parseTimelapse, sampleTimelapse, wowToRender, DEFAULT_OFFSETS, formatPlayed, formatMoney, computeTrailTiles, firstMovementTime} from './timelapse-data.js';
import {equipmentAt, geosetsForEquipment, bakeCharacterSkin, assignBatchTextures} from './char-bake.js';
import {drawTimelapse} from './renderer-timelapse.js';
import {DUSK_ATMOSPHERE, resolveAtmosphere, skyUniform} from './sky.js';

test('native batch textures use replaceable slots and authored TXID metadata, not index counts', () => {
  const batches = [
    {texType:1,indexCount:6,texFdid:12},
    {texType:6,indexCount:6,texFdid:13},
    {texType:0,indexCount:6,texIndex:2,texFdid:14},
    {texType:0,indexCount:6,texIndex:3,texFdid:15},
    {texType:0,indexCount:6,texIndex:4},
    {texType:0,indexCount:6,texIndex:5,texture:'embedded.blp'},
  ];
  const result = assignBatchTextures(batches,{eyeTexIndices:[2],txid:[0,0,0,99,16]});
  assert.deepEqual(result.map(b=>b.texture),[
    '__char_skin__','__char_hair__','__char_eyes__','wowf\\tex\\15.blp','wowf\\tex\\16.blp','embedded.blp',
  ]);
  assert.equal(batches[0].texture,undefined);
  assert.deepEqual(assignBatchTextures([]),[]);
  assert.equal(assignBatchTextures([{}])[0].texture,undefined);
});

test('dusk atmosphere has complete sky uniforms, valley fog and an optional LightData override', () => {
  const dusk=resolveAtmosphere();
  const view={look:[0,0,1],right:[1,0,0],up:[0,1,0],aspect:1};
  assert.deepEqual(dusk,DUSK_ATMOSPHERE);
  assert.ok(dusk.top[2]>dusk.top[0]&&dusk.horizon[0]>dusk.horizon[2]);
  assert.ok(dusk.valleyFog>0&&dusk.valleyFog<1&&dusk.sunDirection[1]>0);
  assert.equal(skyUniform(view,dusk).length,36);
  const dbc={fog:[.1,.2,.3]};
  assert.equal(resolveAtmosphere(dbc,{lightData:()=>undefined}),dbc);
  const context={time:2088};
  const lightData=given=>{
    assert.equal(given,context);
    return {fog:[.8,.7,.6],valleyFog:0};
  };
  assert.deepEqual(resolveAtmosphere(dbc,{profile:{valleyFog:.8},lightData,context}),
    {...DUSK_ATMOSPHERE,fog:[.8,.7,.6],valleyFog:0});
  const night=resolveAtmosphere(undefined,{fallbackColor:[0,0,0],daylight:0});
  assert.deepEqual(night.horizon,[0,0,0]);
  assert.equal(night.sunDirection,undefined);
});

test('Zephras draws at most one fallback, and only without resident terrain', () => {
  for (const [resident, real, synthetic, expected] of [
    [true, true, true, ['trail']],
    [true, false, true, ['trail']],
    [false, true, true, ['heightmap', 'trail']],
    [false, false, true, ['island', 'trail']],
    [false, false, false, ['trail']],
  ]) {
    const draws = [];
    const pass = {
      setPipeline(pipeline) { this.pipeline = pipeline; },
      setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, end() {},
      draw() { draws.push(this.pipeline); },
      drawIndexed() { draws.push(this.pipeline); },
    };
    const texture = {createView() {}};
    const r = {
      timelapseState: {pointCount: 2, visibleSegments: 1, heightRefreshAt: performance.now()},
      timelapsePipeline: 'trail',
      view: {eye: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], look: [0, 0, 1]},
      canvas: {height: 100},
      device: {queue: {writeBuffer() {}}},
      context: {getCurrentTexture: () => texture}, depth: texture,
      tiles: new Map(resident ? [[0, {}]] : []),
      zephrasReal: real ? {pipeline: 'heightmap', indexCount: 3} : undefined,
      timelapseIslandPipeline: synthetic ? 'island' : undefined,
      timelapseIslandCount: synthetic ? 3 : 0,
    };
    drawTimelapse(r, {beginRenderPass: () => pass}, 1, {bend: 0});
    assert.deepEqual(draws, expected);
  }
});

const sampleJson = {
  meta: {character: 'Sarene-Apollo', startTime: 1000, endTime: 1200},
  levels: [
    {lvl: 2, t: 1010, played: 120, money: 50},
    {lvl: 3, t: 1120, played: 360, money: 10525},
  ],
  milestones: [
    {t: 1010, type: 'LevelUp', inst: 0, wowX: -8985, wowY: 497, label: 'Level 2', lvl: 2},
    {t: 1105, type: 'BossKill', inst: 1, wowX: 1330, wowY: -4420, label: 'Hogger'},
  ],
  segments: [
    {t0: 1000, t1: 1020, inst: 2991, lvl: 1, track: 3, cont: false, pts: [[0, 4000, 1800], [10, 4010, 1810]]},
    {t0: 1050, t1: 1070, inst: 0, lvl: 2, track: 3, cont: false, pts: [[0, -8985, 497], [10, -8900, 497], [20, -8800, 497]]},
    {t0: 1100, t1: 1130, inst: 1, lvl: 2, track: 0, cont: false, pts: [[0, 1330, -4420], [30, 1630, -4420]]},
  ],
};

test('wowToRender maps Eastern Kingdoms, Kalimdor, and Zephras Isle and rejects Deeprun Tram', () => {
  const ek = wowToRender(0, -8985, 497, DEFAULT_OFFSETS);
  assert.deepEqual(ek, [DEFAULT_OFFSETS[0][0] - 497, DEFAULT_OFFSETS[0][1] + 8985]);
  const zephras = wowToRender(2991, 2152, 1190, DEFAULT_OFFSETS);
  assert.deepEqual(zephras, [-43373, 6500]);
  assert.equal(wowToRender(369, 0, 0, DEFAULT_OFFSETS), null);
});

test('parseTimelapse compresses idle gaps and tracks cumulative distance including Zephras Isle', () => {
  const tl = parseTimelapse(sampleJson);
  assert.equal(tl.pointCount, 7);
  assert.equal(tl.segments.length, 3);
  // Segment 0: 20s + 0.5s switch + Segment 1: 20s + 0.5s switch + Segment 2: 30s = 71s
  assert.ok(Math.abs(tl.totalActive - 71) < 1e-4, `expected ~71, got ${tl.totalActive}`);
  // Distance: Zephras moved hypot(10,10)=14.14 yd, EK moved 185 yd, Kalimdor moved 300 yd = 499.14 yd
  assert.ok(Math.abs(tl.totalDistance - (485 + Math.hypot(10, 10))) < 1e-1, `expected ~499.14, got ${tl.totalDistance}`);
});

test('sampleTimelapse interpolates position, level, and milestone activeTime', () => {
  const tl = parseTimelapse(sampleJson);
  const start = sampleTimelapse(tl, 0);
  assert.equal(start.inst, 2991);
  assert.equal(start.onContinent, true);

  const midEk = sampleTimelapse(tl, 30.5); // 20 + 0.5 + 10
  assert.equal(midEk.inst, 0);
  assert.equal(midEk.onContinent, true);
  assert.equal(midEk.level, 2);
  assert.ok(Math.abs(midEk.distanceYd - (85 + Math.hypot(10, 10))) < 1);

  const end = sampleTimelapse(tl, tl.totalActive);
  assert.equal(end.inst, 1);
  assert.equal(end.level, 3);
  assert.equal(end.money, 10525);
});

test('formatPlayed and formatMoney format cleanly', () => {
  assert.equal(formatPlayed(842673), '9d 18h 4m');
  assert.equal(formatMoney(2543906), '254g 39s');
  assert.equal(formatMoney(45), '45c');
});

test('wowToRender matches worldmap.js Stormwind gate coordinates', () => {
  const sw = wowToRender(0, -8985, 497, DEFAULT_OFFSETS);
  assert.ok(Math.abs(sw[0] - (17792 - 497)) < 1e-6);
  assert.ok(Math.abs(sw[1] - (1066.6666666666642 + 8985)) < 1e-6);
});

test('computeTrailTiles collects unique ADT tiles and orders forward from playhead', () => {
  const tl = parseTimelapse(sampleJson);
  const res = computeTrailTiles(tl, null, 1, 0);
  assert.ok(res.azeroth >= 9, `expected >= 9 EK tiles with ring=1, got ${res.azeroth}`);
  assert.ok(res.kalimdor >= 9, `expected >= 9 Kalimdor tiles with ring=1, got ${res.kalimdor}`);
  assert.equal(res.total, res.azeroth + res.kalimdor);
  assert.equal(res.tiles[0].inst, 0);

  // Starting from Kalimdor timestamp puts Kalimdor tiles first.
  const fromKal = computeTrailTiles(tl, null, 0, 41);
  assert.equal(fromKal.tiles[0].inst, 1);
});

test('firstMovementTime skips initial stationary pause', () => {
  const pausedJson = {
    ...sampleJson,
    segments: [
      {t0: 1000, t1: 1450, inst: 2991, lvl: 1, track: 3, cont: false, pts: [[0, 4000, 1800], [436, 4000, 1800], [437, 4010, 1800]]},
    ],
  };
  const tl = parseTimelapse(pausedJson);
  assert.equal(firstMovementTime(tl), 436);
});

test('equipmentAt, geosetsForEquipment, and bakeCharacterSkin track gear changes', () => {
  const gearChanges = [
    {activeTime: 10, slot: 5, itemId: 16688},
    {activeTime: 20, slot: 8, itemId: 16682},
    {activeTime: 30, slot: 5, itemId: 999},
  ];
  const manifest = {
    items: {
      16688: {slot: 5, isRobe: true, color: [0.22, 0.40, 0.72]},
      16682: {slot: 8, isRobe: false, color: [0.22, 0.40, 0.72]},
      999: {slot: 5, isRobe: false, color: [0.68, 0.18, 0.16]},
    },
  };
  const eq15 = equipmentAt(gearChanges, 15);
  assert.deepEqual(eq15, {5: 16688});
  assert.ok(geosetsForEquipment(eq15, manifest).includes(1302));

  const eq35 = equipmentAt(gearChanges, 35);
  assert.deepEqual(eq35, {5: 999, 8: 16682});
  assert.ok(!geosetsForEquipment(eq35, manifest).includes(1302));

  const rgba = bakeCharacterSkin(eq35, manifest, 512, 512);
  assert.equal(rgba.length, 512 * 512 * 4);
});
