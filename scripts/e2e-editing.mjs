import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const baseUrl = process.env.LIGHTCUT_URL || 'http://127.0.0.1:5174/';
const outDir = path.resolve('artifacts');
fs.mkdirSync(outDir, { recursive: true });
const userDataDir = path.join(outDir, 'profile-edit-' + Date.now());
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

const shot = (name) => page.screenshot({ path: path.join(outDir, name) });
const state = () =>
  page.evaluate(() => {
    const s = window.__lightcut.useEditorStore.getState();
    const c = window.__lightcut.useClock.getState();
    return {
      name: s.project.name,
      size: [s.project.width, s.project.height],
      time: +(c.timeUs / 1e6).toFixed(3),
      playing: c.playing,
      selClip: s.selectedClipId,
      selTr: s.selectedTransitionId,
      past: s.past.length,
      future: s.future.length,
      tracks: s.project.tracks.map((t) => ({
        kind: t.kind,
        name: t.name,
        clips: t.clips.map((x) => ({
          id: x.id, kind: x.kind, name: x.name, start: +(x.startUs / 1e6).toFixed(3), dur: +(x.durationUs / 1e6).toFixed(3),
          speed: x.speed, inUs: x.inUs, kf: Object.fromEntries(Object.entries(x.keyframes).map(([k, v]) => [k, v.length])),
          fades: [x.fadeInUs, x.fadeOutUs],
          props: { scale: x.props.scale, x: x.props.x, opacity: x.props.opacity },
          text: x.text,
        })),
      })),
      transitions: s.project.transitions.map((t) => ({ id: t.id, type: t.type, dur: +(t.durationUs / 1e6).toFixed(3), from: t.fromClipId, to: t.toClipId })),
      toast: s.toast?.message,
    };
  });
const vt = (s) => s.tracks.find((t) => t.kind === 'video');
const assert = (cond, msg) => {
  if (!cond) {
    console.log('ASSERT FAILED: ' + msg);
    process.exitCode = 1;
  } else {
    console.log('ok - ' + msg);
  }
};

try {
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const files = ['bunny.mp4', 'flower.mp4', 'gradient.png', 'horse.mp3'].map((f) => path.resolve('sample-media', f));
  await page.locator('.media-panel input[type=file]').setInputFiles(files);
  await page.waitForFunction(() => {
    const s = window.__lightcut?.useEditorStore.getState();
    return s && s.importingCount === 0 && s.assets.length >= 4;
  }, null, { timeout: 60000 });
  await page.waitForTimeout(900);

  // ---- A. Aspect ratio ----------------------------------------------------
  await page.locator('.aspect-chip', { hasText: '9:16' }).click();
  await page.waitForTimeout(300);
  let st = await state();
  assert(st.size[0] === 1080 && st.size[1] === 1920, 'aspect 9:16 applied');
  await shot('30-aspect-916.png');
  await page.locator('.aspect-chip', { hasText: '16:9' }).click();
  await page.waitForTimeout(300);

  // ---- B. Scrub + split -----------------------------------------------------
  const ruler = page.locator('.tl-ruler');
  const rb = await ruler.boundingBox();
  await page.mouse.click(rb.x + 4 * 90, rb.y + 15); // zoom = 90 px/s -> 4s
  await page.waitForTimeout(300);
  st = await state();
  assert(Math.abs(st.time - 4) < 0.05, `ruler click seeks to 4s (got ${st.time})`);

  // click first clip to select (clicking at x near 1s)
  const firstClip = page.locator('.tl-clip').first();
  await firstClip.click({ position: { x: 40, y: 28 } });
  await page.waitForTimeout(200);
  st = await state();
  const bunnyId = vt(st).clips[0].id;
  // clicking clip also seeks; reset playhead to 4s precisely via ruler again
  await page.mouse.click(rb.x + 4 * 90, rb.y + 15);
  await page.waitForTimeout(250);
  await page.locator('.tl-tools .tool-btn', { hasText: '分割' }).click();
  await page.waitForTimeout(400);
  st = await state();
  assert(vt(st).clips.length === 2, 'split produced 2 clips on video track');
  assert(vt(st).clips[0].dur === 4 && vt(st).clips[1].dur === 6.027, `split durations 4 / 6.027 (got ${vt(st).clips.map((c) => c.dur)})`);
  assert(st.selClip === vt(st).clips[1].id, 'second half is selected after split');
  const clipBId = vt(st).clips[1].id;
  await shot('31-after-split.png');

  // ---- Undo / redo ---------------------------------------------------------
  await page.locator('.topbar .icon-btn[title^="撤销"]').click();
  await page.waitForTimeout(250);
  st = await state();
  assert(vt(st).clips.length === 1, 'undo restored single clip');
  await page.locator('.topbar .icon-btn[title^="重做"]').click();
  await page.waitForTimeout(250);
  st = await state();
  assert(vt(st).clips.length === 2, 'redo restored split');

  // ---- C. Add media from library --------------------------------------------
  // Go to 4s so the flower is appended at the end of the occupied track
  await page.mouse.click(rb.x + 4 * 90, rb.y + 15);
  await page.waitForTimeout(200);
  await page.locator('.asset-card', { hasText: 'flower.mp4' }).dblclick();
  await page.waitForTimeout(500);
  st = await state();
  assert(vt(st).clips.length === 3, 'double-click asset adds third clip');
  assert(vt(st).clips[2].name === 'flower.mp4' && Math.abs(vt(st).clips[2].start - 10.027) < 0.002, 'flower placed adjacent after bunny at 10.027s');
  const flowerId = vt(st).clips[2].id;

  // add audio (horse) through the + button while playhead is at 10.027 -> audio at 0? playhead 10.027 => starts at 10.027
  await page.mouse.click(rb.x + 1 * 90, rb.y + 15);
  await page.waitForTimeout(200);
  await page.locator('.asset-card', { hasText: 'horse.mp3' }).hover();
  await page.locator('.asset-card', { hasText: 'horse.mp3' }).locator('.icon-btn.accent').click();
  await page.waitForTimeout(500);
  st = await state();
  const audioTrack = st.tracks.find((t) => t.kind === 'audio');
  const visualTrack = st.tracks.find((t) => t.kind === 'video');
  assert(audioTrack && audioTrack.clips.length === 1 && audioTrack.clips[0].kind === 'audio', 'audio asset added to audio track');
  assert(Math.abs(audioTrack.clips[0].start - 1) < 0.05, `audio placed at playhead 1s (got ${audioTrack.clips[0].start})`);

  // add image drawing to video track via drag? Use double click (appends after flower)
  await page.mouse.click(rb.x + 1 * 90, rb.y + 15);
  await page.waitForTimeout(150);
  await page.locator('.asset-card', { hasText: 'gradient.png' }).dblclick();
  await page.waitForTimeout(500);
  st = await state();
  assert(vt(st).clips.length === 4 && vt(st).clips[3].kind === 'image', 'image added to video track');
  await shot('32-multi-clips.png');

  // ---- D. Transition --------------------------------------------------------
  // click last cut-add (between flower and image)
  const cutCount = await page.locator('.cut-add').count();
  console.log('cut-add buttons:', cutCount);
  await page.locator('.tl-lane').first().hover({ position: { x: 600, y: 28 } });
  await page.locator('.cut-add').last().click({ force: true });
  await page.waitForTimeout(400);
  st = await state();
  assert(st.transitions.length === 1 && st.transitions[0].type === 'dissolve' && st.transitions[0].dur === 0.5, 'transition added at last cut');
  assert(st.selTr === st.transitions[0].id, 'new transition is selected');
  await shot('33-transition-added.png');

  // change transition type via inspector
  await page.locator('.tr-type-btn', { hasText: '从左划入' }).click();
  await page.waitForTimeout(300);
  st = await state();
  assert(st.transitions[0].type === 'wipeLeft', 'transition type changed to wipeLeft');
  await shot('34-transition-inspector.png');

  // ---- E. Keyframes on bunny first clip -------------------------------------
  // select first clip via DOM click on clip
  await page.locator('.tl-clip').first().click({ position: { x: 30, y: 28 } });
  await page.waitForTimeout(300);
  st = await state();
  const firstId = vt(st).clips[0].id;
  assert(st.selClip === firstId, 'first clip selected');
  // Go to 0.5s, add keyframe for scale at current value 1
  await page.mouse.click(rb.x + 0.5 * 90, rb.y + 15);
  await page.waitForTimeout(250);
  const scaleProp = page.locator('.prop', { hasText: '缩放' }).first();
  await scaleProp.locator('.kf-btn').click();
  await page.waitForTimeout(300);
  st = await state();
  assert(vt(st).clips[0].kf.scale === 1, 'scale keyframe added at 0.5s');
  // Go to 2.5s and set scale via range slider
  await page.mouse.click(rb.x + 2.5 * 90, rb.y + 15);
  await page.waitForTimeout(250);
  const scaleInput = page.locator('.prop', { hasText: '缩放' }).first().locator('input[type=range]');
  await scaleInput.focus();
  await scaleInput.fill('1.6');
  await page.waitForTimeout(300);
  st = await state();
  assert(vt(st).clips[0].kf.scale === 2, `second scale keyframe created via slider (kf=${JSON.stringify(vt(st).clips[0].kf)})`);
  await shot('35-keyframes.png');
  // click the first keyframe chip to seek, then change easing
  const scaleBlock = page.locator('.prop', { hasText: '缩放' }).first();
  await scaleBlock.locator('.kf-chip').first().click();
  await page.waitForTimeout(250);
  await scaleBlock.locator('.kf-edit select').selectOption('easeInOut');
  await page.waitForTimeout(250);
  const kfInfo = await page.evaluate(() => {
    const s = window.__lightcut.useEditorStore.getState();
    const c = s.project.tracks.find((t) => t.kind === 'video').clips[0];
    return c.keyframes.scale.map((k) => ({ t: k.timeUs / 1e6, v: k.value, e: k.easing }));
  });
  console.log('scale keyframes:', JSON.stringify(kfInfo));
  assert(kfInfo.some((k) => k.e === 'easeInOut'), 'keyframe easing updated');

  // ---- F. Text clip ----------------------------------------------------------
  await page.mouse.click(rb.x + 0.5 * 90, rb.y + 15);
  await page.waitForTimeout(250);
  await page.locator('.tl-tools .tool-btn', { hasText: '文字' }).click();
  await page.waitForTimeout(500);
  st = await state();
  const textTrack = st.tracks.find((t) => t.kind === 'text');
  assert(textTrack && textTrack.clips.length === 1 && textTrack.clips[0].kind === 'text', 'text clip created on text track');
  const ta = page.locator('textarea[aria-label="文字内容"]');
  assert((await ta.count()) === 1, 'text inspector visible for text clip');
  await ta.fill('你好，LightCut\n本地剪辑');
  await page.waitForTimeout(400);
  // toggle background
  await page.locator('.switch[aria-label="文字底衬"]').click();
  await page.waitForTimeout(300);
  st = await state();
  const textClip = st.tracks.find((t) => t.kind === 'text').clips[0];
  console.log('text clip:', JSON.stringify(textClip));
  assert(textClip.text === '你好，LightCut\n本地剪辑', 'text content updated');
  await shot('36-text-clip.png');

  // ---- G. Speed on flower ---------------------------------------------------
  const flowerClipEl = page.locator(`.tl-clip[data-clip-id="${flowerId}"]`);
  await flowerClipEl.click({ position: { x: 40, y: 28 } });
  await page.waitForTimeout(350);
  st = await state();
  assert(st.selClip === flowerId, 'flower clip selected');
  // scroll inspector down to speed section
  await page.locator('.insp-tab', { hasText: '速度' }).click();
  await page.waitForTimeout(150);
  const speedSection = page.locator('.insp-section', { hasText: '速度' }).last();
  await speedSection.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await speedSection.locator('.preset-btn', { hasText: '2×' }).click();
  await page.waitForTimeout(400);
  st = await state();
  const flower2 = vt(st).clips.find((c) => c.id === flowerId);
  const imgClip2 = vt(st).clips.find((c) => c.kind === 'image');
  console.log('after 2x speed:', JSON.stringify({ flower: flower2, image: imgClip2, transitions: st.transitions }));
  assert(flower2.speed === 2 && Math.abs(flower2.dur - 2.528) < 0.003, `flower speed 2x, duration 2.528 (got ${flower2.dur})`);
  assert(flower2.start === 10.027, 'flower start unchanged');
  await shot('37-speed.png');
  // toggle preserve pitch
  const pitchSwitch = page.locator('.switch[aria-label="保持音调"]');
  assert((await pitchSwitch.count()) === 1, 'preserve pitch switch visible at non-1x speed');
  await pitchSwitch.click();
  await page.waitForTimeout(250);
  const preserve = await page.evaluate((id) => {
    const s = window.__lightcut.useEditorStore.getState();
    return s.project.tracks.flatMap((t) => t.clips).find((c) => c.id === id).preservePitch;
  }, flowerId);
  assert(preserve === false, 'preserve pitch toggled off');

  // ---- H. Ripple delete & undo ----------------------------------------------
  // select bunny B and Shift+Delete via keyboard
  const clipBEl = page.locator(`.tl-clip[data-clip-id="${clipBId}"]`);
  await clipBEl.click({ position: { x: 30, y: 28 } });
  await page.waitForTimeout(250);
  const before = await state();
  await page.keyboard.press('Shift+Delete');
  await page.waitForTimeout(400);
  st = await state();
  console.log('after ripple delete:', JSON.stringify({ clips: vt(st).clips.map((c) => [c.kind, c.start, c.dur]), audio: st.tracks.find((t) => t.kind === 'audio').clips.map((c) => c.start), tr: st.transitions }));
  const vidsAfter = vt(st).clips;
  const nonOverlap = vidsAfter.every((c, i) => i === 0 || c.start >= vidsAfter[i - 1].start + vidsAfter[i - 1].dur - 1e-6);
  assert(nonOverlap, 'video clips remain non-overlapping after ripple delete');
  // check images / flower shifted left by bunny B duration (6.027)
  const flowerAfter = vt(st).clips.find((c) => c.id === flowerId);
  const imgBefore = vt(before).clips.find((c) => c.kind === 'image');
  const imgAfter = vt(st).clips.find((c) => c.kind === 'image');
  assert(Math.abs((imgBefore.start - 6.027) - imgAfter.start) < 0.01, `image rippled left by ${(imgBefore.start - imgAfter.start).toFixed(3)}s`);
  assert(Math.abs(flowerAfter.start - 4) < 0.002, `flower rippled left to 4s (got ${flowerAfter.start})`);
  assert(st.transitions.length === 1 && st.transitions[0].from === flowerId, 'transition between rippled neighbours is preserved');
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(350);
  st = await state();
  assert(vt(st).clips.length === vt(before).clips.length, 'undo restored rippled delete');
  assert(st.transitions.length === 1, 'undo restored transition');

  // ---- I. Persistence across reload -----------------------------------------
  await page.waitForTimeout(900);
  const beforeReload = await state();
  await shot('38-before-reload.png');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__lightcut?.useEditorStore.getState().hydrated, null, { timeout: 15000 });
  await page.waitForTimeout(1200);
  const afterReload = await state();
  console.log('before reload clips:', vt(beforeReload).clips.map((c) => [c.kind, c.start, c.dur]));
  console.log('after reload clips:', vt(afterReload).clips.map((c) => [c.kind, c.start, c.dur]));
  assert(vt(afterReload).clips.length === vt(beforeReload).clips.length, 'clips restored after reload');
  assert(afterReload.transitions.length === beforeReload.transitions.length, 'transitions restored after reload');
  assert(afterReload.tracks.find((t) => t.kind === 'text')?.clips.length === 1, 'text clip restored after reload');
  await shot('39-after-reload.png');

  // ---- J. Clip right-click menu & clip-scoped export ----------------------
  const menuClip = vt(afterReload).clips[0];
  const menuClipEl = page.locator(`.tl-clip[data-clip-id="${menuClip.id}"]`);
  // Select a different clip first so the menu proves it retargets selection.
  await page.locator(`.tl-clip[data-clip-id="${vt(afterReload).clips[1].id}"]`).click({ position: { x: 30, y: 28 } });
  await page.waitForTimeout(200);
  await menuClipEl.click({ button: 'right', position: { x: 40, y: 28 } });
  await page.waitForTimeout(250);
  st = await state();
  assert((await page.locator('.ctx-menu').count()) === 1, 'clip context menu opens on right click');
  assert(st.selClip === menuClip.id, 'right-clicked main-track clip becomes selected');
  const menuText = await page.locator('.ctx-menu').innerText();
  for (const label of ['导出所选片段', '在播放头处分割', '复制片段', '与下一片段添加叠化', '波纹删除', '删除片段']) {
    assert(menuText.includes(label), `clip context menu contains "${label}"`);
  }
  await shot('40-clip-context-menu.png');

  // Export the right-clicked clip through the menu.
  await page.locator('.ctx-item', { hasText: '导出所选片段' }).click();
  await page.waitForTimeout(400);
  const exportState = await page.evaluate(() => {
    const s = window.__lightcut.useExportStore.getState();
    return { dialogOpen: s.dialogOpen, scope: s.scope, targetClipId: s.targetClipId, fileName: s.options?.fileName };
  });
  assert(exportState.dialogOpen && exportState.scope === 'clip', 'context menu export opens clip-scoped dialog');
  assert(exportState.targetClipId === menuClip.id, `clip export targets the right-clicked clip (got ${exportState.targetClipId})`);
  const activeScope = await page.locator('.export-form .option-card.active').first().innerText();
  assert(activeScope.includes('当前所选片段'), 'export dialog highlights "当前所选片段" scope');
  await shot('41-context-clip-export.png');
  await page.locator('.export-form .modal-actions .btn-ghost', { hasText: '取消' }).click();
  await page.waitForTimeout(300);
  assert((await page.locator('.modal.export-modal').count()) === 0, 'clip export dialog closes via cancel');

  // Duplicate through the menu, then undo.
  const beforeDup = await state();
  await menuClipEl.click({ button: 'right', position: { x: 40, y: 28 } });
  await page.waitForTimeout(200);
  await page.locator('.ctx-item', { hasText: '复制片段' }).click();
  await page.waitForTimeout(350);
  st = await state();
  assert(vt(st).clips.length === vt(beforeDup).clips.length + 1, 'context menu duplicate adds a clip');
  assert(st.selClip && st.selClip !== menuClip.id, 'duplicated clip becomes selected');
  await page.locator('.topbar .icon-btn[title^="撤销"]').click();
  await page.waitForTimeout(350);
  st = await state();
  assert(vt(st).clips.length === vt(beforeDup).clips.length, 'undo restored clip count after context duplicate');

  // Escape closes the menu without triggering timeline actions.
  await menuClipEl.click({ button: 'right', position: { x: 40, y: 28 } });
  await page.waitForTimeout(200);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  st = await state();
  assert((await page.locator('.ctx-menu').count()) === 0, 'Escape closes clip context menu');
  assert(vt(st).clips.length === vt(beforeDup).clips.length, 'closing menu does not change the timeline');

  // ---- K. Light/dark theme toggle & persistence ----------------------------
  const setTheme = async (target) => {
    for (let i = 0; i < 2; i++) {
      const cur = await page.evaluate(() => document.documentElement.dataset.theme);
      if (cur === target) return cur;
      await page.locator('.theme-toggle').click();
      await page.waitForTimeout(250);
    }
    return page.evaluate(() => document.documentElement.dataset.theme);
  };
  assert((await setTheme('dark')) === 'dark', 'dark theme available');
  await shot('42-theme-dark.png');
  assert((await setTheme('light')) === 'light', 'light theme available via toggle');
  const lightInfo = await page.evaluate(() => ({
    stored: localStorage.getItem('lightcut-theme'),
    meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
    bg: getComputedStyle(document.body).backgroundColor,
    scheme: document.documentElement.style.colorScheme,
  }));
  assert(lightInfo.stored === 'light' && lightInfo.bg === 'rgb(247, 247, 248)', 'light theme stores choice and applies light ground', lightInfo);
  assert(lightInfo.meta === '#f7f7f8' && lightInfo.scheme === 'light', 'light theme updates meta and color-scheme');
  await shot('43-theme-light.png');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__lightcut?.useEditorStore.getState().hydrated, null, { timeout: 15000 });
  await page.waitForTimeout(500);
  assert((await page.evaluate(() => document.documentElement.dataset.theme)) === 'light', 'light theme persists across reload');
  assert((await setTheme('dark')) === 'dark', 'can toggle back to dark theme');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__lightcut?.useEditorStore.getState().hydrated, null, { timeout: 15000 });
  await page.waitForTimeout(400);
  assert((await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 'dark theme persists across reload');

  // ---- L. Drag clips to reorder on the track -------------------------------
  assert(
    await page.evaluate(() =>
      Array.from(document.querySelectorAll('.tl-clip.kind-video .clip-name')).every(
        (el) => getComputedStyle(el).display === 'none',
      ),
    ),
    'video clips hide filename titles on the timeline',
  );
  const beforeDrag = await state();
  const dragClips = vt(beforeDrag).clips;
  assert(dragClips.length >= 2, 'track has at least two clips to reorder');
  const [firstDragClip, secondDragClip] = dragClips;
  const firstBox = await page.locator(`.tl-clip[data-clip-id="${firstDragClip.id}"]`).boundingBox();
  const secondBox = await page.locator(`.tl-clip[data-clip-id="${secondDragClip.id}"]`).boundingBox();
  assert(Boolean(firstBox && secondBox), 'clip elements visible before drag');
  if (firstBox && secondBox) {
    const startX = firstBox.x + Math.min(30, firstBox.width / 2);
    const y = firstBox.y + firstBox.height / 2;
    const dx = secondBox.x + secondBox.width / 2 - (firstBox.x + firstBox.width / 2) + 24;
    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(startX + 8, y, { steps: 2 });
    for (let i = 1; i <= 16; i++) {
      await page.mouse.move(startX + (dx * i) / 16, y);
      await page.waitForTimeout(12);
    }
    const midDragBox = await page.locator(`.tl-clip[data-clip-id="${firstDragClip.id}"]`).boundingBox();
    assert(
      Boolean(midDragBox) && Math.abs(midDragBox.x - (firstBox.x + dx)) < 2,
      'dragged clip floats with the pointer while neighbours reorder',
    );
    assert((await page.locator('.tl-clip.dragging').count()) === 1, 'held clip carries the dragging state');
    await page.mouse.up();
    await page.waitForTimeout(350);
    assert(
      (await page.locator('.tl-clip.dragging, .tl-clip.settling, .tl-lane.drag-active').count()) === 0,
      'drag visuals clear after the clip settles back into its slot',
    );
    const afterDrag = await state();
    const reordered = vt(afterDrag).clips;
    const expectedOrder = [secondDragClip.id, firstDragClip.id, ...dragClips.slice(2).map((c) => c.id)].join('|');
    assert(reordered.map((c) => c.id).join('|') === expectedOrder, 'dragging a clip past its neighbour moves it after that clip');
    assert(
      reordered.every((c) => c.dur === dragClips.find((before) => before.id === c.id).dur),
      'reorder keeps every clip duration',
    );
    const totalEnd = (clips) => Math.max(...clips.map((c) => c.start + c.dur));
    assert(Math.abs(totalEnd(reordered) - totalEnd(dragClips)) < 0.01, 'reorder preserves the track end time');
    assert(
      reordered.every((c, i) => i === 0 || reordered[i - 1].start + reordered[i - 1].dur <= c.start + 0.001),
      'reordered clips do not overlap',
    );
    assert(afterDrag.past === beforeDrag.past + 1, 'drag reorder adds one undo step');
    await shot('44-reorder-after-drag.png');
    await page.locator('.topbar .icon-btn[title^="撤销"]').click();
    await page.waitForTimeout(350);
    const afterUndo = await state();
    assert(
      JSON.stringify(vt(afterUndo).clips.map((c) => [c.id, c.start])) ===
        JSON.stringify(dragClips.map((c) => [c.id, c.start])),
      'undo restores the pre-drag clip order and positions',
    );
  }

  // ---- M. Audio track clips reorder the same way ----------------------------
  await page.locator('.asset-card', { hasText: 'horse.mp3' }).dblclick();
  await page.waitForTimeout(500);
  const audioBefore = await state();
  const audioClips = audioBefore.tracks.find((t) => t.kind === 'audio').clips;
  assert(audioClips.length >= 2, 'audio track has at least two clips to reorder');
  const [audioFirst, audioSecond] = audioClips;
  const audioFirstBox = await page.locator(`.tl-clip[data-clip-id="${audioFirst.id}"]`).boundingBox();
  const audioSecondBox = await page.locator(`.tl-clip[data-clip-id="${audioSecond.id}"]`).boundingBox();
  assert(Boolean(audioFirstBox && audioSecondBox), 'audio clip elements visible before drag');
  if (audioFirstBox && audioSecondBox) {
    const startX = audioFirstBox.x + Math.min(30, audioFirstBox.width / 2);
    const y = audioFirstBox.y + audioFirstBox.height / 2;
    const dx = audioSecondBox.x + audioSecondBox.width / 2 - (audioFirstBox.x + audioFirstBox.width / 2) + 24;
    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(startX + 8, y, { steps: 2 });
    for (let i = 1; i <= 16; i++) {
      await page.mouse.move(startX + (dx * i) / 16, y);
      await page.waitForTimeout(12);
    }
    await page.mouse.up();
    await page.waitForTimeout(350);
    const audioAfter = await state();
    const audioReordered = audioAfter.tracks.find((t) => t.kind === 'audio').clips;
    const expectedAudio = [audioSecond.id, audioFirst.id, ...audioClips.slice(2).map((c) => c.id)].join('|');
    assert(audioReordered.map((c) => c.id).join('|') === expectedAudio, 'dragging an audio clip past its neighbour reorders the audio track');
    assert(audioAfter.past === audioBefore.past + 1, 'audio drag reorder adds one undo step');
    await shot('45-audio-reorder-after-drag.png');
    await page.locator('.topbar .icon-btn[title^="撤销"]').click();
    await page.waitForTimeout(350);
    const audioUndo = await state();
    const audioUndone = audioUndo.tracks.find((t) => t.kind === 'audio').clips;
    assert(
      JSON.stringify(audioUndone.map((c) => [c.id, c.start])) === JSON.stringify(audioClips.map((c) => [c.id, c.start])),
      'undo restores the pre-drag audio clip order and positions',
    );
  }

  // ---- N. Wheel over the tracks pans the timeline horizontally ---------------
  const wheelStart = await page.evaluate(() => {
    const scroller = document.querySelector('.tl-scroll');
    const lane = document.querySelector('.tl-lane.lane-video').getBoundingClientRect();
    return {
      scrollLeft: scroller.scrollLeft,
      overflow: scroller.scrollWidth - scroller.clientWidth,
      x: lane.x + Math.min(300, lane.width / 2),
      y: lane.y + lane.height / 2,
      zoom: window.__lightcut.useEditorStore.getState().zoom,
    };
  });
  assert(wheelStart.overflow > 200, 'timeline has horizontal room to scroll');
  if (wheelStart.overflow > 200) {
    await page.mouse.move(wheelStart.x, wheelStart.y);
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(200);
    const scrolledForward = await page.evaluate(() => document.querySelector('.tl-scroll').scrollLeft);
    assert(scrolledForward > wheelStart.scrollLeft, 'wheel down over a track slides the clips forward');
    await page.mouse.wheel(0, -150);
    await page.waitForTimeout(200);
    const scrolledBack = await page.evaluate(() => document.querySelector('.tl-scroll').scrollLeft);
    assert(scrolledBack < scrolledForward, 'wheel up over a track slides the clips backward');
    assert(
      (await page.evaluate(() => window.__lightcut.useEditorStore.getState().zoom)) === wheelStart.zoom,
      'plain wheel pans horizontally without changing timeline zoom',
    );
  }
} catch (err) {
  console.log('SCRIPT ERROR:', err.stack || err);
  process.exitCode = 1;
  await shot('99-error.png').catch(() => {});
}

console.log('logs:', logs.join('\n') || '(none)');
console.log('userDataDir:', userDataDir);
await ctx.close();
