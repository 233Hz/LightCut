// Export benchmark: builds a fixed timeline from sample-media and prints phase timings.
// Usage:
//   npx vite --port 5174   (in another terminal)
//   node scripts/bench-export.mjs [--duration=30] [--fps=30] [--resolution=1080p]
//        [--quality=high] [--audio] [--out=bench.mp4]
// Env: LIGHTCUT_URL (default http://127.0.0.1:5174/), CHROME_PATH.
import { chromium } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}
const hasFlag = (name) => process.argv.slice(2).includes(`--${name}`);

const durationSec = Math.max(1, Number(arg('duration', '30')) || 30);
const fps = Number(arg('fps', '30')) === 60 ? 60 : 30;
const resolution = arg('resolution', '1080p') === '720p' ? '720p' : '1080p';
const quality = ['standard', 'high', 'ultra'].includes(arg('quality', 'high')) ? arg('quality', 'high') : 'high';
const withAudio = hasFlag('audio');
const outName = arg('out', `bench-${resolution}-${fps}fps-${durationSec}s${withAudio ? '-audio' : ''}.mp4`);

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

const baseUrl = process.env.LIGHTCUT_URL || 'http://127.0.0.1:5174/';
const outDir = path.resolve('artifacts');
fs.mkdirSync(outDir, { recursive: true });
const userDataDir = path.join(outDir, 'profile-bench-' + Date.now());
const chromePath = findChrome();
if (!chromePath || !fs.existsSync(chromePath)) {
  console.error('No Chrome/Edge executable found. Set CHROME_PATH.');
  process.exit(1);
}

const ctx = await chromium.launchPersistentContext(userDataDir, {
  executablePath: chromePath,
  headless: false,
  viewport: { width: 1600, height: 1000 },
  args: ['--autoplay-policy=no-user-gesture-required'],
  acceptDownloads: true,
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
const logs = [];
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warning') logs.push(`[${msg.type()}] ${msg.text()}`);
});
page.on('pageerror', (err) => logs.push(`[pageerror] ${err.message}`));

async function waitExportDone(timeoutMs = 600000) {
  const start = Date.now();
  let last = '';
  for (;;) {
    const st = await page.evaluate(() => {
      const s = window.__lightcut.useExportStore.getState();
      return { status: s.status, progress: s.progress, stage: s.stage, error: s.error };
    });
    const line = `${st.status} ${Math.round(st.progress * 100)}% ${st.stage}${st.error ? ' ERR: ' + st.error : ''}`;
    if (line !== last) {
      console.log(`  [${((Date.now() - start) / 1000).toFixed(1)}s] ${line}`);
      last = line;
    }
    if (st.status === 'done' || st.status === 'error' || st.status === 'cancelled') return st;
    if (Date.now() - start > timeoutMs) throw new Error('export timed out');
    await page.waitForTimeout(250);
  }
}

function ffmpegCheckpoints(file, times) {
  const bin = process.env.FFMPEG_PATH || 'ffmpeg';
  const probe = spawnSync(bin, ['-version'], { stdio: 'ignore' });
  if (probe.error) return null;
  const hashes = {};
  for (const t of times) {
    const res = spawnSync(
      bin,
      ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=160:90', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    if (res.status === 0 && res.stdout?.length) {
      hashes[t] = crypto.createHash('sha256').update(res.stdout).digest('hex').slice(0, 16);
    }
  }
  return hashes;
}

let failed = 0;
try {
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const files = ['bunny.mp4', 'flower.mp4', 'gradient.png', 'horse.mp3'].map((f) => path.resolve('sample-media', f));
  await page.locator('.media-panel input[type=file]').setInputFiles(files);
  await page.waitForFunction(
    () => {
      const s = window.__lightcut?.useEditorStore.getState();
      return s && s.importingCount === 0 && s.assets.length >= 4;
    },
    null,
    { timeout: 60000 },
  );
  await page.waitForTimeout(600);

  const summary = await page.evaluate(
    ({ durationSec, withAudio }) => {
      const api = window.__lightcut;
      const store = api.useEditorStore;
      const s0 = store.getState();
      s0.newProject();
      const assetsNow = () => store.getState().assets;
      const find = (name) => assetsNow().find((a) => a.name === name);
      const bunny = find('bunny.mp4');
      const targetUs = Math.round(durationSec * 1e6);
      const videoTrackEnd = () => {
        const t = store.getState().project.tracks.find((tr) => tr.kind === 'video');
        return t ? Math.max(0, ...t.clips.map((c) => c.startUs + c.durationUs)) : 0;
      };
      const trimLastVideoToTarget = () => {
        const state = store.getState();
        const track = state.project.tracks.find((tr) => tr.kind === 'video');
        const last = track?.clips[track.clips.length - 1];
        if (!last) return;
        const end = last.startUs + last.durationUs;
        if (end <= targetUs) return;
        state.beginGesture();
        state.trimClipLive(last.id, 'end', targetUs);
        state.endGesture();
      };
      let guard = 0;
      while (videoTrackEnd() < targetUs - 500 && guard++ < 200) {
        store.getState().addAssetToTimeline(bunny.id, { atUs: videoTrackEnd() });
      }
      trimLastVideoToTarget();

      if (withAudio) {
        const horse = find('horse.mp3');
        const audioEnd = () => {
          const t = store.getState().project.tracks.find((tr) => tr.kind === 'audio');
          return t ? Math.max(0, ...t.clips.map((c) => c.startUs + c.durationUs)) : 0;
        };
        guard = 0;
        while (audioEnd() < targetUs - 500 && guard++ < 500) {
          store.getState().addAssetToTimeline(horse.id, { atUs: audioEnd() });
        }
      }
      const p = store.getState().project;
      const duration = Math.max(
        ...p.tracks.flatMap((t) => t.clips.map((c) => (c.assetId ? c.startUs + c.durationUs : 0))),
      );
      return {
        durationSec: +(duration / 1e6).toFixed(3),
        videoClips: p.tracks.find((t) => t.kind === 'video')?.clips.length ?? 0,
        audioClips: p.tracks.find((t) => t.kind === 'audio')?.clips.length ?? 0,
      };
    },
    { durationSec, withAudio },
  );
  console.log('timeline:', JSON.stringify(summary));
  if (Math.abs(summary.durationSec - durationSec) > 0.2) {
    throw new Error(`timeline duration mismatch: ${summary.durationSec}s vs ${durationSec}s`);
  }

  const resLabel = resolution === '720p' ? '720P' : '1080P';
  const fpsLabel = `${fps} fps`;
  const qualityLabel = { standard: '标准', high: '高清', ultra: '超清' }[quality];
  await page.locator('.export-btn').click();
  await page.waitForSelector('.modal.export-modal');
  await page.locator('.export-form input.text-field').fill(outName);
  await page.locator('.option-card', { hasText: resLabel }).click();
  await page.locator('.option-card', { hasText: fpsLabel }).click();
  await page.locator('.option-card', { hasText: qualityLabel }).click();
  await page.waitForTimeout(150);

  const downloadPromise = page.waitForEvent('download', { timeout: 600000 });
  const wallStart = Date.now();
  await page.locator('.export-form .btn-primary').click();
  const st = await waitExportDone();
  if (st.status !== 'done') throw new Error(`export failed: ${st.status} ${st.error || ''}`);
  const wallMs = Date.now() - wallStart;
  const download = await downloadPromise;
  const outPath = path.join(outDir, outName);
  await download.saveAs(outPath);
  const size = fs.statSync(outPath).size;
  const timing = await page.evaluate(() => window.__lightcut.useExportStore.getState().lastTiming);

  console.log(`saved ${outName}: ${size} bytes (${(size / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`wall total: ${(wallMs / 1000).toFixed(2)}s`);
  console.log('\nstage timings (ms):');
  if (timing) {
    const preferred = [
      'totalMs',
      'codecCheckMs',
      'fileReadMs',
      'audioDecodeMs',
      'audioStretchMs',
      'audioMixMs',
      'audioOfflineMixMs',
      'workerStartupMs',
      'totalWorkerMs',
      'audioEncodeMs',
      'renderMs',
      'videoDecodeWaitMs',
      'blitMs',
      'videoEncodeMs',
      'finalizeMs',
      'downloadTriggerMs',
      'opfsSaveMs',
      'outputFrames',
      'videoFrameRequests',
      'videoDecodedFrames',
      'videoIteratorRestarts',
      'videoRandomFetches',
    ];
    for (const key of preferred) {
      if (typeof timing[key] === 'number') {
        console.log(`  ${key.padEnd(22)} ${timing[key].toFixed ? timing[key].toFixed(2) : timing[key]}`);
      }
    }
    if (timing.videoDecodeByAssetMs) {
      for (const [assetId, ms] of Object.entries(timing.videoDecodeByAssetMs)) {
        console.log(`  decode[${assetId.slice(0, 12)}]      ${Number(ms).toFixed(2)}`);
      }
    }
  } else {
    console.log('  (no timing data)');
  }

  const checkpoints = [0.2, durationSec / 2, Math.max(0.5, durationSec - 0.5)];
  const hashes = ffmpegCheckpoints(outPath, checkpoints);
  if (hashes && Object.keys(hashes).length > 0) {
    console.log('\ncheckpoint frame hashes (160x90 rgb24):');
    for (const [t, h] of Object.entries(hashes)) console.log(`  t=${t}s  ${h}`);
  }
  const fileHash = crypto.createHash('sha256').update(fs.readFileSync(outPath)).digest('hex');
  console.log(`file sha256: ${fileHash}`);
} catch (err) {
  failed++;
  console.log('SCRIPT ERROR:', err.stack || err);
} finally {
  console.log('console logs:', logs.slice(0, 10).join('\n') || '(none)');
  await ctx.close();
  process.exit(failed === 0 ? 0 : 1);
}
