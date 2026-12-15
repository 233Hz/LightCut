# AGENTS.md

LightCut: browser-only video editor (no backend, no uploads). React 19 + TypeScript + Vite + Zustand + Mediabunny/WebCodecs. UI copy is Chinese (`index.html` is `zh-CN`); keep new user-facing strings Chinese.

## Commands

```bash
npm install
npm run dev        # Vite on http://127.0.0.1:5173 (host is pinned to 127.0.0.1)
npm run build      # tsc --noEmit && vite build -> dist/
npm run typecheck  # tsc --noEmit only
npm test           # vitest run (node env, tests/**/*.test.ts)
npx vitest run tests/project.test.ts -t "split"   # single test / file
```

- No ESLint/Prettier config exists. Do not add a linter or reformat wholesale; match surrounding style.
- Toolchain is on very new majors (TS 7, Vite 8, React 19, Vitest 5, Mediabunny 1.x). Prefer the installed APIs over older examples from memory.
- `dist/` is generated; never edit it by hand.

## Architecture

```
src/core/     pure logic: types, project model, time/animation, scene/transitions,
              composition renderer, audio + WSOLA, media probing, IndexedDB/OPFS storage
src/engine/   preview engine, playback clock, export orchestration, export bitrate config
src/workers/  export.worker.ts (WebCodecs H.264/AAC + MP4 muxing)
src/store/    Zustand editor state, undo stack, autosave
src/ui/       React panels/components
src/styles/   base/panels/inspector/timeline/dialogs, imported by src/styles.css
tests/        Vitest unit tests (pure modules only)
scripts/      optional Playwright e2e scripts
```

Rules that are easy to break:

- **Time is integer microseconds.** Use `US`, `secToUs`, `usToSec`, `roundUs` from `src/core/time.ts`; never store seconds in `Project`/`Clip`. `MIN_CLIP_US` = 0.1 s.
- **One renderer for preview and export.** Both paths call `renderComposition` (`src/core/render.ts`). Do not fork composition logic; any visual change must be verified through both `engine/preview.ts` and `workers/export.worker.ts`. Rendering must stay deterministic (no `Date.now()`/`Math.random()` inside frame composition).
- **All project mutations live in `src/core/project.ts`** as pure `(project) => newProject` functions that clone and maintain invariants (no overlaps, ripple moves, trim/split, speed remapping, transition validation). UI/store code should call these, not mutate `Project` in place.
- **Transport state is separate.** Playhead lives in `useClock` (`src/engine/clock.ts`), not the editor store, so 60 fps updates don't re-render the whole UI. Read it via `useClock.getState().timeUs`.
- **Undo via store helpers.** `apply()` pushes one undo step (max 50) and skips when the updater returns the same project reference. Continuous pointer/keyboard edits must wrap in `beginGesture()` / `endGesture()` and use the `*Live` actions; otherwise every event becomes an undo entry.
- **Editing pauses playback** through the pause hook registered by the preview engine (`registerPauseHook`).
- **Export split:** main thread validates options and mixes audio with `OfflineAudioContext`; the worker only decodes/composites/encodes. Worker code must stay DOM-free (OffscreenCanvas only) and imports must be worker-safe. Source files are transferred as a `Record<assetId, File>`.
- **Persistence contract:** snapshot `{version: 1, project, assets}` saved to IndexedDB `lightcut-db` on a 450 ms debounce; asset bytes go to OPFS (`assets/<id>.bin`) with IndexedDB fallback. Changing the snapshot shape requires handling the old version in `store/editor.ts#init` + `core/storage.ts`.

## Testing notes

- Vitest runs with `environment: 'node'`: tests must not touch DOM, `AudioContext`, OPFS, or WebCodecs. Test pure `src/core/*` and `src/engine/exportConfig.ts` only. Reuse `tests/helpers.ts` (`makeClip`, `withClips`, `secs`) instead of hand-building projects.
- There is no coverage for the preview engine, worker, or UI; rely on the e2e scripts for those.
- E2E scripts require a **dev server on port 5174** (not the default 5173), headed Chrome, and the dev-only `window.__lightcut` hook exposed in `src/main.tsx`:

```bash
npx vite --port 5174
node scripts/e2e-editing.mjs
node scripts/test-export-rich.mjs
```

  Env: `LIGHTCUT_URL` (default `http://127.0.0.1:5174/`), `CHROME_PATH` (default Windows Chrome path). Screenshots/exports go to `artifacts/` (gitignored) and the scripts need real Chrome codecs — they cannot run headless/CI without H.264+AAC.

## Environment constraints

- Target is desktop Chrome/Edge; H.264/AAC export depends on platform WebCodecs encoders. Firefox/Safari/mobile are unsupported. Don't "fix" codec failures by switching formats without checking `canEncodeVideo`/`canEncodeAudio` in `engine/exporter.ts`.
- `sample-media/` (bunny.mp4, flower.mp4, gradient.png, horse.mp3) is for manual/e2e testing.
- No CI, no git hooks, and no repo-local `opencode.json`; this file is the only instruction source.
