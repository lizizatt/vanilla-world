import test from 'node:test';
import assert from 'node:assert/strict';
import { wowfUrlForPath, withWowfOverlay } from './wowf-source.js';
import { mapIcons } from './worldmap.js';

test('wowfUrlForPath routes Riverglades EK tiles, Zephras tiles, and wowf assets', () => {
  assert.equal(wowfUrlForPath('World\\Maps\\Azeroth\\Azeroth_40_44.adt'), '/wowf/riverglades/riverglades_40_44.adt');
  assert.equal(wowfUrlForPath('World\\Maps\\Azeroth\\Azeroth_32_48.adt'), null);
  assert.equal(wowfUrlForPath('World\\Maps\\Zephras\\Zephras_29_25.adt'), '/wowf/zephras/zephras_29_25.adt');
  assert.equal(wowfUrlForPath('wowf\\m2\\8029658.m2'), '/wowf/m2/8029658.m2');
  assert.equal(wowfUrlForPath('wowf\\wmo\\336024_000.wmo'), '/wowf/wmo/336024_000.wmo');
  assert.equal(wowfUrlForPath('wowf\\tex\\7543455.blp'), '/wowf/tex/7543455.blp');
});

test('withWowfOverlay serves matched paths via fetch and falls back to base source', async () => {
  const base = {
    fingerprint: 'base1',
    archives: ['a.mpq'],
    stats: {},
    async read(p) { return new TextEncoder().encode(`base:${p}`); },
  };
  const src = withWowfOverlay(base, {
    async fetcher(url) {
      return { ok: true, async arrayBuffer() { return new TextEncoder().encode(`wowf:${url}`).buffer; } };
    },
  });
  assert.equal(src.fingerprint, 'base1+wowf1');
  assert.equal(new TextDecoder().decode(await src.read('wowf\\m2\\123.m2')), 'wowf:/wowf/m2/123.m2');
  assert.equal(new TextDecoder().decode(await src.read('World\\Maps\\Kalimdor\\Kalimdor_32_32.adt')), 'base:World\\Maps\\Kalimdor\\Kalimdor_32_32.adt');
});

test('mapIcons adds Riverglades waypoint only when wowf=true', () => {
  const manifest = { spawn: [0, 0, 0], regions: [{ map: 'Azeroth', tile_origin: [0, 0], placement: [0, 0] }] };
  assert.equal(mapIcons(manifest, [0, 0]).some(i => i.id === 'riverglades'), false);
  const withWowf = mapIcons(manifest, [0, 0], { wowf: true });
  assert.equal(withWowf.some(i => i.id === 'riverglades'), true);
});
