import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {chromium} from 'playwright';

const WOW_DATA = process.env.WOW_DATA || 'C:\\Users\\liz\\vanilla-world-runtime\\data\\5875';
const TIMELAPSE_JSON = process.env.TIMELAPSE_JSON || 'C:\\Users\\liz\\.copilot\\session-state\\eec037c2-9a8e-4c77-bfb4-fb8f277bb713\\files\\sarene-apollo-timelapse.json';
const OUT_DIR = path.resolve(process.env.OUT_DIR || path.join(os.tmpdir(), 'azeroth-timelapse-frames'));
const PORT = process.env.PORT || '4299';
const W = Number(process.env.W) || 1280;
const H = Number(process.env.H) || 720;
const FRAMES = Number(process.env.FRAMES) || 10;
const CAMERA_MODE = process.env.CAMERA_MODE || 'orbital';
const START_PROGRESS = Number(process.env.START_PROGRESS ?? 0.25);
const END_PROGRESS = Number(process.env.END_PROGRESS ?? 1.0);

fs.mkdirSync(OUT_DIR, {recursive: true});

const hasMpq = fs.existsSync(WOW_DATA) && fs.readdirSync(WOW_DATA).some(f => /\.mpq$/i.test(f));

const server = spawn(process.execPath, ['server.mjs'], {
  cwd: path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  env: {...process.env, PORT},
  stdio: ['ignore', 'pipe', 'pipe'],
});

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Server start timeout')), 15000);
  server.stdout.on('data', chunk => {
    if (String(chunk).includes('Local world:')) { clearTimeout(timer); resolve(); }
  });
  server.stderr.on('data', chunk => console.error(String(chunk)));
  server.on('exit', code => { clearTimeout(timer); reject(new Error(`Server exited with ${code}`)); });
});

let ctx;
try {
  ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'edge-tl-')), {
    channel: 'msedge',
    headless: true,
    args: ['--mute-audio', '--enable-unsafe-webgpu', '--use-angle=default', '--enable-features=Vulkan'],
    viewport: {width: W, height: H},
    serviceWorkers: 'block',
  });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('pageerror', err => console.error('PAGEERROR:', err.stack || err.message));
  page.on('console', m => { if (m.type() === 'error') console.error('CONSOLE_ERROR:', m.text()); });

  if (hasMpq) {
    await page.goto(`http://127.0.0.1:${PORT}/?test&flight&planet`);
    await page.waitForFunction(() => !document.getElementById('select').disabled, null, {timeout: 60000});
    await page.locator('#files').setInputFiles(WOW_DATA);
  } else {
    console.log(`No MPQ files found in ${WOW_DATA}; using ?body=elune&test for WebGPU timelapse verification.`);
    await page.goto(`http://127.0.0.1:${PORT}/?body=elune&test`);
  }
  await page.waitForFunction(() => worldEvidence.ready || worldEvidence.errors.length, null, {timeout: 300000});

  const errors = await page.evaluate(() => worldEvidence.errors);
  if (errors.length) throw new Error(`World load errors: ${errors.join('; ')}`);

  const resume = page.locator('button[value="resume"]');
  if (await resume.isVisible()) await resume.click();
  await page.evaluate(() => document.getElementById('welcome')?.remove());
  await page.waitForTimeout(2000);

  const jsonText = fs.readFileSync(TIMELAPSE_JSON, 'utf8');
  await page.evaluate(([raw, camMode]) => {
    const data = JSON.parse(raw);
    window.worldTest.timelapse.load(data, 'Sarene-Apollo');
    window.worldTest.timelapse.setCameraMode(camMode);
  }, [jsonText, CAMERA_MODE]);

  // Let initial far terrain settle around the first frame.
  await page.evaluate(p => {
    const st = window.worldTest.timelapse.state();
    window.worldTest.timelapse.seek(st.totalActive * p);
  }, START_PROGRESS);
  await page.waitForTimeout(3000);

  for (let i = 0; i < FRAMES; i++) {
    const p = FRAMES === 1 ? END_PROGRESS : START_PROGRESS + (END_PROGRESS - START_PROGRESS) * (i / (FRAMES - 1));
    await page.evaluate(prog => {
      const st = window.worldTest.timelapse.state();
      window.worldTest.timelapse.seek(st.totalActive * prog);
    }, p);
    await page.waitForTimeout(120);
    const outPath = path.join(OUT_DIR, `frame_${String(i + 1).padStart(6, '0')}.png`);
    await page.screenshot({path: outPath});
  }

  const finalState = await page.evaluate(() => window.worldTest.timelapse.state());
  console.log(JSON.stringify({outDir: OUT_DIR, frames: FRAMES, finalState}));
} finally {
  await ctx?.close();
  server.kill();
}
