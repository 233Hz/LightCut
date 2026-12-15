import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const baseUrl = process.env.LIGHTCUT_URL || 'http://127.0.0.1:5174/';
const outDir = path.resolve('artifacts');
fs.mkdirSync(outDir, { recursive: true });
const userDataDir = path.join(outDir, 'profile-rich-' + Date.now());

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
const downloads = [];
page.on('download', (d) => downloads.push(d));

let failed = 0;
const assert = (cond, msg, extra) => {
  if (cond) console.log('ok - ' + msg);
  else {
    failed++;
    console.log('ASSERT FAILED: ' + msg + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''));
  }
};
const shot = (name) => page.screenshot({ path: path.join(outDir, name) });

async function waitExportDone(timeoutMs = 180000) {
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
    await page.waitForTimeout(400);
  }
}

async function saveDownload(download, fileName) {
  const target = path.join(outDir, fileName);
  await download.saveAs(target);
  const size = fs.statSync(target).size;
  console.log(`saved ${fileName}: ${size} bytes (suggested: ${download.suggestedFilename()})`);
  return { target, size, suggested: download.suggestedFilename() };
}

async function analyze({ base64, times, audioIntervals }) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.playsInline = true;
  video.src = url;
  const meta = await new Promise((resolve) => {
    video.onloadedmetadata = () =>
      resolve({ duration: video.duration, width: video.videoWidth, height: video.videoHeight });
    video.onerror = () => resolve({ error: 'video error ' + (video.error?.message || video.error?.code || '') });
    setTimeout(() => resolve({ error: 'metadata timeout' }), 10000);
  });
  await new Promise((resolve) => {
    if (video.readyState >= 2) return resolve();
    video.onloadeddata = () => resolve();
    setTimeout(resolve, 5000);
  });
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth || 1280;
  canvas.height = video.videoHeight || 720;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const frames = [];
  for (const t of times || []) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        video.removeEventListener('seeked', finish);
        resolve();
      };
      video.addEventListener('seeked', finish);
      video.currentTime = Math.max(0, Math.min(t, video.duration - 0.05));
      setTimeout(finish, 5000);
    });
    await new Promise((r) => setTimeout(r, 60));
    g.drawImage(video, 0, 0, canvas.width, canvas.height);
    const { width: w, height: h } = canvas;
    const d = g.getImageData(0, 0, w, h).data;
    let sum = 0;
    let n = 0;
    let bright = 0;
    let dark = 0;
    let dim = 0;
    let light = 0;
    let centerN = 0;
    const x0 = Math.floor(w * 0.25);
    const x1 = Math.floor(w * 0.75);
    const y0 = Math.floor(h * 0.26);
    const y1 = Math.floor(h * 0.74);
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const i = (y * w + x) * 4;
        const r = d[i];
        const gg = d[i + 1];
        const b = d[i + 2];
        sum += (r + gg + b) / 3;
        n++;
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) {
          centerN++;
          if (r > 235 && gg > 235 && b > 235) bright++;
          if (r < 45 && gg < 45 && b < 45) dark++;
          if (r < 80 && gg < 80 && b < 80) dim++;
          if (r > 110 && gg > 110 && b > 110) light++;
        }
      }
    }
    const px = (fx, fy) => {
      const i = (Math.floor(h * fy) * w + Math.floor(w * fx)) * 4;
      return [d[i], d[i + 1], d[i + 2]];
    };
    frames.push({
      t,
      mean: +(sum / n).toFixed(1),
      brightCenterPct: +((bright / centerN) * 100).toFixed(2),
      darkCenterPct: +((dark / centerN) * 100).toFixed(2),
      dimCenterPct: +((dim / centerN) * 100).toFixed(2),
      lightCenterPct: +((light / centerN) * 100).toFixed(2),
      corner: px(0.03, 0.05),
      left: px(0.08, 0.5),
      right: px(0.92, 0.5),
    });
  }
  URL.revokeObjectURL(url);
  let audio = null;
  if (audioIntervals && audioIntervals.length > 0) {
    try {
      const ac = new AudioContext();
      const buf = await ac.decodeAudioData(bytes.buffer.slice(0));
      const sr = buf.sampleRate;
      const chans = [buf.getChannelData(0), buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)];
      const rms = (a, b) => {
        const s = Math.max(0, Math.floor(a * sr));
        const e = Math.min(chans[0].length, Math.floor(b * sr));
        let acc = 0;
        for (let c = 0; c < 2; c++) {
          let one = 0;
          for (let i = s; i < e; i++) one += chans[c][i] * chans[c][i];
          acc = Math.max(acc, Math.sqrt(one / Math.max(1, e - s)));
        }
        return +acc.toFixed(5);
      };
      audio = { ok: true, duration: buf.duration, sampleRate: sr, channels: buf.numberOfChannels };
      audio.rms = {};
      for (const [label, a, b] of audioIntervals) audio.rms[label] = rms(a, b);
      await ac.close();
    } catch (err) {
      audio = { ok: false, error: String(err) };
    }
  }
  return { meta, frames, audio };
}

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
  await page.waitForTimeout(800);

  // ------------------------------------------------------------------ rich timeline
  const info = await page.evaluate(() => {
    const api = window.__lightcut;
    const store = api.useEditorStore;
    const setPlayhead = (us) => api.useClock.setState({ timeUs: Math.round(us) });
    let s = store.getState();
    const byName = (n) => s.assets.find((a) => a.name === n);
    const videoClips = () => store.getState().project.tracks.find((t) => t.kind === 'video').clips;
    const bunny = videoClips()[0];
    s.beginGesture();
    s.trimClipLive(bunny.id, 'end', 3_000_000);
    s.endGesture();

    store.getState().addAssetToTimeline(byName('flower.mp4').id, { atUs: 3_000_000 });
    let flower = videoClips().find((c) => c.name === 'flower.mp4');
    store.getState().beginGesture();
    store.getState().trimClipLive(flower.id, 'end', 6_000_000);
    store.getState().endGesture();

    store.getState().addAssetToTimeline(byName('gradient.png').id, { atUs: 6_000_000 });
    let grad = videoClips().find((c) => c.kind === 'image');
    store.getState().beginGesture();
    store.getState().trimClipLive(grad.id, 'end', 8_000_000);
    store.getState().endGesture();

    store.getState().addTransitionAtCut(bunny.id, flower.id, 'dissolve');
    store.getState().addTransitionAtCut(flower.id, grad.id, 'wipeLeft');

    store.getState().addAssetToTimeline(byName('horse.mp3').id, { atUs: 1_000_000 });
    let horse = store.getState().project.tracks.find((t) => t.kind === 'audio').clips[0];
    store.getState().setSpeed(horse.id, 0.5);

    // Only the pitch-preserved (WSOLA) horse clip should be audible.
    setPlayhead(0.5e6);
    store.getState().applyProps(bunny.id, { volume: 0 });
    store.getState().applyProps(flower.id, { volume: 0 });

    // Scale keyframes on bunny: 1.0 at 0.5s -> 1.3 at 2.5s.
    setPlayhead(0.5e6);
    store.getState().toggleKeyframeAtPlayhead(bunny.id, 'scale');
    setPlayhead(2.5e6);
    store.getState().applyPropById(bunny.id, 'scale', 2.5e6, 1.3);

    // Text overlay with scale keyframes.
    setPlayhead(1e6);
    store.getState().addText();
    s = store.getState();
    const textId = s.selectedClipId;
    s.setTextContent(textId, '本地剪辑 · LightCut');
    s.setTextStyle(textId, { fontSize: 92, background: '#101218b3' });
    s.toggleKeyframeAtPlayhead(textId, 'scale');
    s.applyPropById(textId, 'scale', 2.5e6, 1.15);

    setPlayhead(2.2e6);
    s = store.getState();
    return {
      duration: Math.max(...s.project.tracks.flatMap((t) => t.clips.map((c) => c.startUs + c.durationUs))),
      tracks: s.project.tracks.map((t) => ({ kind: t.kind, clips: t.clips.map((c) => ({ id: c.id, kind: c.kind, name: c.name, start: c.startUs / 1e6, dur: c.durationUs / 1e6, speed: c.speed, keys: Object.fromEntries(Object.entries(c.keyframes).map(([k, v]) => [k, v.length])), volume: c.props.volume })) })),
      transitions: s.project.transitions.map((t) => ({ type: t.type, dur: t.durationUs / 1e6 })),
      history: s.past.length,
    };
  });
  console.log('rich timeline:', JSON.stringify(info, null, 1));
  assert(Math.abs(info.duration / 1e6 - 8) < 0.01, 'timeline duration is 8s');
  assert(info.transitions.length === 2, 'two transitions present');
  assert(info.tracks.find((t) => t.kind === 'text').clips.length === 1, 'text clip present');
  await page.waitForTimeout(700);
  await shot('40-rich-preview.png');

  // ------------------------------------------------------------------ export #1 (rich)
  await page.locator('.export-btn').click();
  await page.waitForSelector('.modal.export-modal');
  await page.locator('.export-form input.text-field').fill('rich-test.mp4');
  await page.locator('.option-card', { hasText: '720p' }).click();
  await page.locator('.option-card', { hasText: '30 fps' }).click();
  await page.locator('.option-card', { hasText: '标准' }).click();
  await page.waitForTimeout(200);
  await shot('41-rich-export-dialog.png');
  const dlStart = downloads.length;
  await page.locator('.export-form .btn-primary').click();
  const st1 = await waitExportDone();
  assert(st1.status === 'done', 'rich export reaches done', st1);
  await page.waitForTimeout(800);
  await shot('42-rich-export-done.png');
  assert(downloads.length === dlStart + 1, 'rich export triggered one download');
  const saved1 = await saveDownload(downloads[downloads.length - 1], 'rich-test.mp4');
  assert(saved1.suggested === 'rich-test.mp4', 'download file name is rich-test.mp4', saved1.suggested);
  assert(saved1.size > 300_000, 'rich export is reasonably large', saved1.size);

  const b64a = fs.readFileSync(saved1.target).toString('base64');
  const rich = await page
    .evaluate(analyze, {
      base64: b64a,
      times: [0.3, 1.5, 2.5, 3.0, 5.0, 6.0, 7.5],
      audioIntervals: [
        ['silence_head', 0.1, 0.9],
        ['horse_start', 1.2, 2.0],
        ['horse_tail', 3.2, 3.8],
        ['silence_tail', 4.4, 7.5],
      ],
    })
    .catch((e) => ({ error: String(e) }));
  console.log('rich analysis:', JSON.stringify(rich, null, 1));
  if (!rich.error) {
    assert(Math.abs(rich.meta.duration - 8) < 0.2, 'exported duration ~8s', rich.meta);
    assert(rich.meta.width === 1280 && rich.meta.height === 720, 'exported 1280x720', rich.meta);
    const [f03, f15, f25, f30, f50, f60, f75] = rich.frames;
    assert(f03.mean > 20 && f25.mean > 20, 'video frames are not black', [f03.mean, f25.mean]);
    assert(f60.mean > 20, 'mid-wipe frame is not black', f60.mean);
    // Scale keyframe + semi-transparent dark box (#101218b3 at 70%) + white text: the box dims the
    // bright bunny background inside the sampled centre region, glyphs stay near-white.
    assert(f25.dimCenterPct > 12 && f25.brightCenterPct > 2, 'text overlay (dim box + white glyphs) visible at 2.5s', {
      bright: f25.brightCenterPct,
      dim: f25.dimCenterPct,
    });
    assert(f03.brightCenterPct < f25.brightCenterPct && f03.dimCenterPct < f25.dimCenterPct, 'text overlay is absent before the text clip starts', [
      f03.brightCenterPct,
      f25.brightCenterPct,
      f03.dimCenterPct,
      f25.dimCenterPct,
    ]);
    // Mid wipe at 6.0s: new gradient clip covers the left half, flower is still on the right.
    const [lr, lg, lb] = f60.left;
    assert(lb > lg + 15 && lb > 60, 'wipe brings the purple gradient in from the left at the cut', f60.left);
    assert(Math.abs(lr - f60.right[0]) + Math.abs(lg - f60.right[1]) + Math.abs(lb - f60.right[2]) > 45, 'right half still shows the outgoing clip at mid-wipe', f60);
    // After the wipe ends only the gradient remains: left half matches the gradient revealed at
    // mid-wipe (60% left -> full left) and the right half no longer shows the outgoing flower clip.
    const diffLeft = Math.abs(f75.left[0] - f60.left[0]) + Math.abs(f75.left[1] - f60.left[1]) + Math.abs(f75.left[2] - f60.left[2]);
    const diffRight = Math.abs(f75.right[0] - f60.right[0]) + Math.abs(f75.right[1] - f60.right[1]) + Math.abs(f75.right[2] - f60.right[2]);
    assert(diffLeft < 25, 'after the wipe the left half still shows the gradient image', { left75: f75.left, left60: f60.left, diffLeft });
    assert(diffRight > 45, 'after the wipe the right half shows the gradient instead of the outgoing clip', { right75: f75.right, right60: f60.right, diffRight });
    if (rich.audio?.ok) {
      const r = rich.audio.rms;
      assert(rich.audio.channels === 2, 'exported audio has 2 channels', rich.audio);
      assert(r.silence_head < 0.002, 'bunny/flower audio muted -> head is silent', r);
      assert(r.horse_start > 0.01, 'WSOLA-stretched horse audio is audible around 1.2-2.0s', r);
      assert(r.horse_tail > 0.005, 'stretched audio continues until ~4s', r);
      assert(r.silence_tail < 0.002, 'audio ends after the stretched clip', r);
    } else {
      assert(false, 'audio decodes from rich export', rich.audio);
    }
  } else {
    assert(false, 'rich analysis ran', rich.error);
  }

  // ------------------------------------------------------------------ export #2 (text only, no audio track)
  await page.locator('.export-done .btn-ghost', { hasText: '完成' }).click();
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const api = window.__lightcut;
    const store = api.useEditorStore;
    store.getState().newProject();
    api.useClock.setState({ timeUs: 0 });
    store.getState().addText();
    const s = store.getState();
    const id = s.selectedClipId;
    s.setTextContent(id, 'LightCut 导出测试');
    s.setTextStyle(id, { fontSize: 104, background: 'transparent', color: '#ffffff' });
    // Fade the text opacity down to 0 over its 3s duration: key 1 at 0s, key 0.25 at 2s.
    s.toggleKeyframeAtPlayhead(id, 'opacity');
    s.applyPropById(id, 'opacity', 2_000_000, 0.25);
  });
  await page.waitForTimeout(500);
  await shot('43-textonly-preview.png');
  await page.locator('.export-btn').click();
  await page.waitForSelector('.modal.export-modal');
  await page.locator('.export-form input.text-field').fill('text-only.mp4');
  await page.locator('.option-card', { hasText: '720p' }).click();
  await page.locator('.option-card', { hasText: '30 fps' }).click();
  await page.locator('.option-card', { hasText: '标准' }).click();
  const summary = await page.locator('.export-summary').innerText();
  console.log('text-only summary:', summary.replace(/\n+/g, ' | '));
  const dlStart2 = downloads.length;
  await page.locator('.export-form .btn-primary').click();
  const st2 = await waitExportDone();
  assert(st2.status === 'done', 'text-only export reaches done', st2);
  await page.waitForTimeout(700);
  assert(downloads.length === dlStart2 + 1, 'text-only export triggered one download');
  const saved2 = await saveDownload(downloads[downloads.length - 1], 'text-only.mp4');
  await shot('44-textonly-export-done.png');

  const b64b = fs.readFileSync(saved2.target).toString('base64');
  const textOnly = await page
    .evaluate(analyze, { base64: b64b, times: [0.2, 1.0, 2.5], audioIntervals: [] })
    .catch((e) => ({ error: String(e) }));
  console.log('text-only analysis:', JSON.stringify(textOnly, null, 1));
  if (!textOnly.error) {
    assert(Math.abs(textOnly.meta.duration - 3) < 0.15, 'text-only duration ~3s', textOnly.meta);
    assert(textOnly.meta.width === 1280 && textOnly.meta.height === 720, 'text-only is 1280x720', textOnly.meta);
    const [t02, t10, t25] = textOnly.frames;
    // Background is pure black on a project with no video clips.
    assert(t02.corner.every((v) => v < 20), 'empty video background is black', t02.corner);
    // Opacity keyframes 1 -> 0.25 over 2s: at 0.2s glyphs are ~236 (white), at 1.0s ~159 (grey),
    // at 2.5s ~64 (dim). Number of bright(>235) pixels shrinks as the keyframes dim the text.
    assert(t02.brightCenterPct > 2, 'white text glyphs render in exported frames at 0.2s', t02.brightCenterPct);
    assert(t10.lightCenterPct > 1.5, 'glyphs are mid-grey (opacity ~0.63) at 1.0s', t10.lightCenterPct);
    assert(t10.brightCenterPct < t02.brightCenterPct, 'opacity keyframes dim the text by 1.0s', [t02.brightCenterPct, t10.brightCenterPct]);
    assert(t25.lightCenterPct < t10.lightCenterPct && t25.brightCenterPct < t02.brightCenterPct, 'opacity keyframes dim the text further by 2.5s', {
      t02: t02.brightCenterPct,
      t10: t10.lightCenterPct,
      t25: t25.lightCenterPct,
      t25mean: t25.mean,
    });
  } else {
    assert(false, 'text-only analysis ran', textOnly.error);
  }

  // ------------------------------------------------------------------ cancel path
  await page.locator('.export-done .btn-ghost', { hasText: '完成' }).click();
  await page.waitForTimeout(200);
  const dlStart3 = downloads.length;
  await page.locator('.export-btn').click();
  await page.waitForSelector('.modal.export-modal');
  await page.locator('.export-form input.text-field').fill('cancel-me.mp4');
  await page.locator('.option-card', { hasText: '1080p' }).click();
  await page.locator('.option-card', { hasText: '60 fps' }).click();
  await page.locator('.option-card', { hasText: '超清' }).click();
  await page.locator('.export-form .btn-primary').click();
  await page.waitForFunction(
    () => {
      const s = window.__lightcut.useExportStore.getState();
      return s.status === 'exporting' && s.progress > 0.08;
    },
    null,
    { timeout: 30000 },
  );
  await shot('45-cancel-progress.png');
  await page.locator('.btn-danger-ghost', { hasText: '取消导出' }).click();
  await page.waitForTimeout(300);
  const cancelled = await page.evaluate(() => {
    const s = window.__lightcut.useExportStore.getState();
    return { status: s.status, stage: s.stage, result: s.result, dialogOpen: s.dialogOpen };
  });
  assert(cancelled.status === 'cancelled' && cancelled.result === null, 'cancel sets status to cancelled and drops the result', cancelled);
  await page.waitForTimeout(2500);
  assert(downloads.length === dlStart3, 'cancelled export triggers no download');
  const afterCancel = await page.evaluate(() => {
    const s = window.__lightcut.useExportStore.getState();
    return { status: s.status, formVisible: Boolean(document.querySelector('.export-form')) };
  });
  assert(afterCancel.status === 'cancelled' && afterCancel.formVisible, 'dialog returns to the form after cancelling', afterCancel);
  await shot('46-cancel-done.png');
} catch (err) {
  failed++;
  console.log('SCRIPT ERROR:', err.stack || err);
  await shot('99-rich-error.png').catch(() => {});
} finally {
  console.log('console logs:', logs.slice(0, 20).join('\n') || '(none)');
  console.log(failed === 0 ? 'ALL CHECKS PASSED' : `${failed} CHECK(S) FAILED`);
  console.log('userDataDir:', userDataDir);
  await ctx.close();
  process.exit(failed === 0 ? 0 : 1);
}
