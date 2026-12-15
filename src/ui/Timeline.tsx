import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeftToLine,
  Copy,
  Download,
  Eye,
  EyeOff,
  Film,
  Image as ImageIcon,
  Layers,
  Magnet,
  Music,
  Plus,
  Scissors,
  Trash2,
  Type,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import clsx from 'clsx';
import type { Asset, Clip, Track, Transition } from '../core/types';
import { TRANSITION_LABELS } from '../core/types';
import { US, clamp } from '../core/time';
import { getProjectDuration } from '../core/project';
import { previewEngine } from '../engine/preview';
import { useClock } from '../engine/clock';
import { useExportStore } from '../engine/exporter';
import { useEditorStore } from '../store/editor';
import { ASSET_MIME } from './dnd';
import { useElementSize } from './hooks';
import { isZoomGesture, zoomFactorFromWheel } from './zoom';

const HEAD_W = 160;
const RULER_H = 32;
const ROW_H = 56;
const ROW_GAP = 4;
const RULER_GAP = 4;
const BOTTOM_PAD = 8;

/** Subscribes only to the clock so 60fps playhead movement never re-renders the whole timeline. */
function TimelinePlayhead({ pxPerSec }: { pxPerSec: number }) {
  const left = useClock((s) => HEAD_W + (s.timeUs / US) * pxPerSec);
  return (
    <div className="tl-playhead" style={{ transform: `translateX(${left}px)` }}>
      <div className="tl-playhead-line" />
      <div className="tl-playhead-knob" />
    </div>
  );
}

/** Playhead marker inside the sticky ruler (drawn above the vertical playhead line). */
function RulerPlayhead({ pxPerSec }: { pxPerSec: number }) {
  const left = useClock((s) => (s.timeUs / US) * pxPerSec);
  return <div className="tl-ruler-playhead" style={{ transform: `translateX(${left}px)` }} />;
}

function Waveform({
  waveform,
  inUs,
  spanUs,
  totalUs,
}: {
  waveform?: number[];
  inUs: number;
  spanUs: number;
  totalUs: number;
}) {
  if (!waveform || waveform.length === 0) return null;
  const N = 90;
  const total = waveform.length;
  const startFrac = totalUs > 0 ? clamp(inUs / totalUs, 0, 1) : 0;
  const endFrac = totalUs > 0 ? clamp((inUs + spanUs) / totalUs, 0, 1) : 1;
  const top: string[] = [];
  const bottom: string[] = [];
  for (let i = 0; i <= N; i++) {
    const frac = startFrac + ((endFrac - startFrac) * i) / N;
    const idx = Math.min(total - 1, Math.max(0, Math.floor(frac * total)));
    const amp = Math.max(0.025, waveform[idx] ?? 0);
    const x = ((i / N) * 100).toFixed(2);
    const h = amp * 45;
    top.push(`${x},${(50 - h).toFixed(2)}`);
    bottom.push(`${x},${(50 + h).toFixed(2)}`);
  }
  const points = [...top, ...bottom.reverse()].join(' ');
  return (
    <svg className="clip-wave" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <polygon points={points} />
    </svg>
  );
}

function clipLabel(clip: Clip, asset?: Asset): string {
  if (clip.kind === 'text') return (clip.text ?? '').split('\n')[0].trim() || '文字';
  return clip.name || asset?.name || '片段';
}

function ClipKindIcon({ kind, size = 12 }: { kind: Clip['kind']; size?: number }) {
  if (kind === 'audio') return <Music size={size} />;
  if (kind === 'text') return <Type size={size} />;
  if (kind === 'image') return <ImageIcon size={size} />;
  return <Film size={size} />;
}

function tickLabel(sec: number, withDecimal: boolean): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const base = `${m}:${String(s).padStart(2, '0')}`;
  if (!withDecimal) return base;
  const tenths = Math.round((sec - Math.floor(sec)) * 10) % 10;
  return `${base}.${tenths}`;
}

interface RulerTick {
  x: number;
  major: boolean;
  label?: string;
}

function buildRulerTicks(contentWidth: number, pxPerSec: number): RulerTick[] {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const stepSec = steps.find((s) => s * pxPerSec >= 84) ?? 600;
  const minorStep = stepSec / 5;
  const totalSec = contentWidth / pxPerSec;
  const ticks: RulerTick[] = [];
  for (let i = 0; i * minorStep <= totalSec && i < 3000; i++) {
    const sec = i * minorStep;
    const x = Math.round(sec * pxPerSec) + 0.5;
    if (x > contentWidth - 1) break;
    const major = i % 5 === 0;
    ticks.push({
      x,
      major,
      label: major && x + 44 < contentWidth ? tickLabel(sec, stepSec < 1) : undefined,
    });
  }
  return ticks;
}

interface TrimSession {
  edge: 'start' | 'end';
  edge0: number;
  startX: number;
  dragging: boolean;
}

export function Timeline() {
  const project = useEditorStore((s) => s.project);
  const assets = useEditorStore((s) => s.assets);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedTransitionId = useEditorStore((s) => s.selectedTransitionId);
  const pxPerSec = useEditorStore((s) => s.zoom);
  const snapEnabled = useEditorStore((s) => s.snapEnabled);
  const [scrollRef, size] = useElementSize<HTMLDivElement>();
  const [dropTrackId, setDropTrackId] = useState<string | null>(null);

  const assetById = useMemo(() => {
    const map = new Map<string, Asset>();
    for (const asset of assets) map.set(asset.id, asset);
    return map;
  }, [assets]);

  const tracks = project.tracks;
  const contentWidth = Math.max(280, size.width - HEAD_W, (Math.max(getProjectDuration(project) / US + 6, 10)) * pxPerSec);
  const contentHeight = RULER_H + RULER_GAP + tracks.length * (ROW_H + ROW_GAP) + BOTTOM_PAD;
  const ticks = useMemo(() => buildRulerTicks(contentWidth, pxPerSec), [contentWidth, pxPerSec]);
  const clipCount = tracks.reduce((n, t) => n + t.clips.length, 0);

  // ---- Zoom anchoring: keep the playhead (or the wheel cursor) at the same viewport position ----
  const prevZoomRef = useRef(pxPerSec);
  const wheelAnchorRef = useRef<{ timeSec: number; viewX: number } | null>(null);
  useEffect(() => {
    const prev = prevZoomRef.current;
    prevZoomRef.current = pxPerSec;
    const el = scrollRef.current;
    if (!el || prev === pxPerSec) return;
    const wheelAnchor = wheelAnchorRef.current;
    wheelAnchorRef.current = null;
    if (wheelAnchor) {
      el.scrollLeft = Math.max(0, wheelAnchor.timeSec * pxPerSec + HEAD_W - wheelAnchor.viewX);
      return;
    }
    const tSec = useClock.getState().timeUs / US;
    const viewX = tSec * prev + HEAD_W - el.scrollLeft;
    el.scrollLeft = Math.max(0, tSec * pxPerSec + HEAD_W - viewX);
  }, [pxPerSec, scrollRef]);

  // ---- Ctrl/⌘ + wheel zooms the timeline instead of the browser page ----
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!isZoomGesture(e)) return;
      e.preventDefault();
      const store = useEditorStore.getState();
      const current = store.zoom;
      const next = clamp(Math.round(current * zoomFactorFromWheel(e)), 16, 260);
      if (next === current) return;
      const rect = el.getBoundingClientRect();
      const viewX = e.clientX - rect.left;
      wheelAnchorRef.current = {
        timeSec: (viewX + el.scrollLeft - HEAD_W) / current,
        viewX,
      };
      store.setZoom(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scrollRef]);

  // ---- Follow the playhead while playing ----
  useEffect(() => {
    return useClock.subscribe((state, prev) => {
      if (!state.playing || state.timeUs === prev.timeUs) return;
      const el = scrollRef.current;
      if (!el) return;
      const x = HEAD_W + (state.timeUs / US) * pxPerSec;
      const viewStart = el.scrollLeft + HEAD_W;
      const viewEnd = el.scrollLeft + el.clientWidth;
      if (x > viewEnd - 48 || x < viewStart) {
        el.scrollLeft = Math.max(0, x - HEAD_W - 64);
      }
    });
  }, [pxPerSec, scrollRef]);

  // ---- Snapping ---------------------------------------------------------
  const collectSnapTargets = (excludeClipId?: string): number[] => {
    const state = useEditorStore.getState();
    const targets: number[] = [0, useClock.getState().timeUs];
    for (const track of state.project.tracks) {
      for (const clip of track.clips) {
        if (clip.id === excludeClipId) continue;
        targets.push(clip.startUs, clip.startUs + clip.durationUs);
      }
    }
    return targets;
  };

  const snapRaw = (rawUs: number, targets: number[], thresholdUs: number): number => {
    let best = rawUs;
    let bestDist = thresholdUs;
    for (const target of targets) {
      const d = Math.abs(rawUs - target);
      if (d < bestDist) {
        bestDist = d;
        best = target;
      }
    }
    return best;
  };

  // ---- Scrubbing --------------------------------------------------------
  const beginScrub = (clientX: number, originLeft: number, moveEvent?: PointerEvent) => {
    const apply = (x: number) => {
      const state = useEditorStore.getState();
      const max = Math.max(0, getProjectDuration(state.project));
      previewEngine.seekTo(clamp(((x - originLeft) / pxPerSec) * US, 0, max));
    };
    if (useClock.getState().playing) previewEngine.pause();
    apply(clientX);
    const move = (ev: PointerEvent) => apply(ev.clientX);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    void moveEvent;
  };

  const onRulerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    beginScrub(e.clientX, rect.left);
  };

  const onLanePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target !== e.currentTarget) return;
    useEditorStore.getState().clearSelection();
    const rect = e.currentTarget.getBoundingClientRect();
    beginScrub(e.clientX, rect.left);
  };

  // ---- Clip dragging & trimming -----------------------------------------
  const onClipPointerDown = (e: ReactPointerEvent<HTMLDivElement>, clip: Clip) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.clip-handle')) return;
    e.stopPropagation();
    const store = useEditorStore.getState();
    store.selectClip(clip.id);
    const laneEl = (e.currentTarget as HTMLElement).closest('.tl-lane') as HTMLElement | null;
    if (!laneEl) return;
    const laneRect = laneEl.getBoundingClientRect();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startUs0 = clip.startUs;
    const durUs = clip.durationUs;
    let dragging = false;
    let lastClientX = e.clientX;

    const move = (ev: PointerEvent) => {
      lastClientX = ev.clientX;
      const dx = ev.clientX - startClientX;
      const dy = ev.clientY - startClientY;
      if (!dragging) {
        if (Math.abs(dx) < 4 || Math.abs(dx) < Math.abs(dy)) return;
        dragging = true;
        store.beginGesture();
      }
      const state = useEditorStore.getState();
      let rawStart = Math.max(0, startUs0 + (dx / pxPerSec) * US);
      if (state.snapEnabled) {
        const targets = collectSnapTargets(clip.id);
        const threshold = (8 / pxPerSec) * US;
        let best = rawStart;
        let bestDist = threshold;
        for (const target of targets) {
          const dStart = Math.abs(rawStart - target);
          if (dStart < bestDist) {
            bestDist = dStart;
            best = target;
          }
          const dEnd = Math.abs(rawStart + durUs - target);
          if (dEnd < bestDist) {
            bestDist = dEnd;
            best = target - durUs;
          }
        }
        rawStart = Math.max(0, best);
      }
      state.moveClipLive(clip.id, Math.round(rawStart));
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
    };
    const up = (ev: PointerEvent) => {
      cleanup();
      if (dragging) {
        useEditorStore.getState().endGesture();
        return;
      }
      // Simple click: select and move the playhead to the clicked position inside the clip.
      const time = clamp(((ev.clientX - laneRect.left) / pxPerSec) * US, clip.startUs, clip.startUs + clip.durationUs - 1);
      previewEngine.seekTo(time);
      void lastClientX;
    };
    const cancel = () => {
      cleanup();
      if (dragging) useEditorStore.getState().endGesture();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };

  const onTrimPointerDown = (e: ReactPointerEvent<HTMLDivElement>, clip: Clip, edge: 'start' | 'end') => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const store = useEditorStore.getState();
    store.selectClip(clip.id);
    const session: TrimSession = {
      edge,
      edge0: edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs,
      startX: e.clientX,
      dragging: false,
    };
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - session.startX;
      if (!session.dragging) {
        if (Math.abs(dx) < 2) return;
        session.dragging = true;
        store.beginGesture();
      }
      const state = useEditorStore.getState();
      let raw = session.edge0 + (dx / pxPerSec) * US;
      if (state.snapEnabled) {
        raw = snapRaw(raw, collectSnapTargets(clip.id), (8 / pxPerSec) * US);
      }
      state.trimClipLive(clip.id, session.edge, Math.round(Math.max(0, raw)));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    const up = () => {
      cleanup();
      if (session.dragging) useEditorStore.getState().endGesture();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // ---- Drag & drop assets onto lanes ------------------------------------
  const onLaneDragOver = (e: ReactDragEvent<HTMLDivElement>, trackId: string) => {
    if (!e.dataTransfer.types.includes(ASSET_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (dropTrackId !== trackId) setDropTrackId(trackId);
  };

  const onLaneDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDropTrackId(null);
    }
  };

  const onLaneDrop = (e: ReactDragEvent<HTMLDivElement>, track: Track) => {
    if (!e.dataTransfer.types.includes(ASSET_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropTrackId(null);
    const assetId = e.dataTransfer.getData(ASSET_MIME);
    if (!assetId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    let timeUs = Math.max(0, ((e.clientX - rect.left) / pxPerSec) * US);
    if (useEditorStore.getState().snapEnabled) {
      timeUs = Math.max(0, snapRaw(timeUs, collectSnapTargets(), (8 / pxPerSec) * US));
    }
    useEditorStore.getState().addAssetToTimeline(assetId, { atUs: Math.round(timeUs), trackId: track.id });
  };

  // ---- Toolbar actions ---------------------------------------------------
  const store = useEditorStore.getState();
  const fitZoom = () => {
    const durSec = Math.max(1, getProjectDuration(useEditorStore.getState().project) / US + 1);
    const available = Math.max(200, size.width - HEAD_W - 32);
    useEditorStore.getState().setZoom(clamp(available / durSec, 16, 260));
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
  };

  return (
    <section className="timeline-panel">
      <div className="tl-toolbar">
        <div className="tl-tools">
          <button className="tool-btn" onClick={() => useEditorStore.getState().addText()} title="在播放头处添加文字片段">
            <Type size={14} />
            文字
          </button>
          <span className="tb-divider" />
          <button
            className="tool-btn"
            disabled={!selectedClipId}
            onClick={() => useEditorStore.getState().splitSelected()}
            title="在播放头处分割所选片段 (S)"
          >
            <Scissors size={14} />
            分割
          </button>
          <button
            className="tool-btn"
            disabled={!selectedClipId}
            onClick={() => useEditorStore.getState().duplicateSelected()}
            title="复制所选片段 (Ctrl+D)"
          >
            <Copy size={14} />
            复制
          </button>
          <button
            className="tool-btn"
            disabled={!selectedClipId && !selectedTransitionId}
            onClick={() => useEditorStore.getState().deleteSelected(false)}
            title="删除所选内容 (Delete)"
          >
            <Trash2 size={14} />
            删除
          </button>
          <button
            className="tool-btn"
            disabled={!selectedClipId}
            onClick={() => useEditorStore.getState().deleteSelected(true)}
            title="删除片段并让同轨道后续片段左移 (Shift+Delete)"
          >
            <ArrowLeftToLine size={14} />
            波纹删除
          </button>
          <span className="tb-divider" />
          <button
            className="tool-btn"
            disabled={!selectedClipId}
            onClick={() => useExportStore.getState().openDialog('clip')}
            title="仅导出当前所选片段（忽略其他轨道与转场）"
          >
            <Download size={14} />
            导出片段
          </button>
        </div>
        <div className="tl-tools right">
          <button
            className={clsx('tool-btn', snapEnabled && 'active')}
            onClick={() => useEditorStore.getState().toggleSnap()}
            title="拖动片段时吸附到片段边缘和播放头"
          >
            <Magnet size={14} />
            吸附{snapEnabled ? '开' : '关'}
          </button>
          <span className="tb-divider" />
          <button className="icon-btn sm" title="缩小时间线" onClick={() => useEditorStore.getState().setZoom(pxPerSec / 1.25)}>
            <ZoomOut size={14} />
          </button>
          <input
            className="range zoom-slider"
            type="range"
            min={16}
            max={260}
            step={1}
            value={pxPerSec}
            aria-label="时间线缩放"
            title={`时间线缩放：${Math.round(pxPerSec)} 像素/秒`}
            onChange={(e) => useEditorStore.getState().setZoom(Number(e.target.value))}
            style={{ ['--p' as string]: `${((pxPerSec - 16) / (260 - 16)) * 100}%` }}
          />
          <button className="icon-btn sm" title="放大时间线" onClick={() => useEditorStore.getState().setZoom(pxPerSec * 1.25)}>
            <ZoomIn size={14} />
          </button>
          <button className="tool-btn subtler" onClick={fitZoom} title="缩放至完整时间线">
            适应
          </button>
        </div>
      </div>

      <div className="tl-scroll" ref={scrollRef}>
        <div className="tl-content" style={{ width: HEAD_W + contentWidth, height: contentHeight }}>
          <div className="tl-ruler-row" style={{ height: RULER_H, marginBottom: RULER_GAP }}>
            <div className="tl-corner" style={{ width: HEAD_W, height: RULER_H }}>
              <span className="corner-label">轨道</span>
              <div className="corner-actions">
                <button
                  className="corner-btn"
                  title="添加叠加轨道（可把素材拖到该轨道制作画中画）"
                  onClick={() => useEditorStore.getState().ensureOverlayTrack()}
                >
                  <Layers size={14} />
                </button>
                <button className="corner-btn" title="添加文字片段" onClick={() => useEditorStore.getState().addText()}>
                  <Type size={14} />
                </button>
              </div>
            </div>
            <div className="tl-ruler" style={{ width: contentWidth, height: RULER_H }} onPointerDown={onRulerPointerDown}>
              {ticks.map((tick, i) =>
                tick.major ? (
                  <div className="tick major" key={i} style={{ left: tick.x }}>
                    {tick.label && <span className="tick-label">{tick.label}</span>}
                  </div>
                ) : (
                  <div className="tick minor" key={i} style={{ left: tick.x }} />
                ),
              )}
              <RulerPlayhead pxPerSec={pxPerSec} />
            </div>
          </div>

          {tracks.map((track) => {
            const cuts: { a: Clip; b: Clip; transition?: Transition }[] = [];
            for (let k = 0; k + 1 < track.clips.length; k++) {
              const a = track.clips[k];
              const b = track.clips[k + 1];
              if (a.startUs + a.durationUs === b.startUs) {
                cuts.push({
                  a,
                  b,
                  transition: project.transitions.find((t) => t.fromClipId === a.id && t.toClipId === b.id),
                });
              }
            }
            const laneMuted = track.muted && (track.kind === 'audio' || track.kind === 'video');
            const laneHidden = track.hidden && track.kind !== 'audio';
            return (
              <div className="tl-row" key={track.id} style={{ height: ROW_H, marginBottom: ROW_GAP }}>
                <div className={clsx('tl-head', laneHidden || laneMuted ? 'flag-off' : undefined)} style={{ width: HEAD_W, height: ROW_H }}>
                  <div className="head-main">
                    <span className={clsx('track-icon', `k-${track.kind}`)}>
                      {track.kind === 'video' && <Film size={14} />}
                      {track.kind === 'overlay' && <Layers size={14} />}
                      {track.kind === 'text' && <Type size={14} />}
                      {track.kind === 'audio' && <Music size={14} />}
                    </span>
                    <span className="track-name" title={track.name}>
                      {track.name}
                    </span>
                  </div>
                  <div className="head-actions">
                    {track.kind !== 'audio' && (
                      <button
                        className={clsx('head-btn', track.hidden && 'off')}
                        title={track.hidden ? '显示轨道' : '隐藏轨道'}
                        onClick={() => useEditorStore.getState().toggleTrackFlag(track.id, 'hidden', !track.hidden)}
                      >
                        {track.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    )}
                    {(track.kind === 'audio' || track.kind === 'video') && (
                      <button
                        className={clsx('head-btn', track.muted && 'off')}
                        title={track.muted ? '取消静音' : '静音轨道'}
                        onClick={() => useEditorStore.getState().toggleTrackFlag(track.id, 'muted', !track.muted)}
                      >
                        {track.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                      </button>
                    )}
                  </div>
                </div>

                <div
                  className={clsx(
                    'tl-lane',
                    `lane-${track.kind}`,
                    dropTrackId === track.id && 'drop-target',
                    (laneHidden || laneMuted) && 'flag-off',
                  )}
                  style={{ width: contentWidth, height: ROW_H }}
                  data-track-id={track.id}
                  onPointerDown={onLanePointerDown}
                  onDragOver={(e) => onLaneDragOver(e, track.id)}
                  onDragLeave={onLaneDragLeave}
                  onDrop={(e) => onLaneDrop(e, track)}
                >
                  {track.clips.map((clip) => {
                    const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
                    const left = (clip.startUs / US) * pxPerSec;
                    const width = Math.max(8, (clip.durationUs / US) * pxPerSec);
                    const selected = selectedClipId === clip.id;
                    const hasThumb = Boolean(asset?.thumbnail) && (clip.kind === 'video' || clip.kind === 'image');
                    const keyCount = (Object.values(clip.keyframes) as Array<Array<unknown> | undefined>).reduce(
                      (n, list) => n + (list?.length ?? 0),
                      0,
                    );
                    const label = clipLabel(clip, asset);
                    const assetDuration = asset && asset.durationUs > 0 ? asset.durationUs : 0;
                    return (
                      <div
                        key={clip.id}
                        className={clsx('tl-clip', `kind-${clip.kind}`, selected && 'selected')}
                        style={{ left, width }}
                        data-clip-id={clip.id}
                        title={`${label} · 时长 ${(clip.durationUs / US).toFixed(2)}s${clip.speed !== 1 ? ` · ${clip.speed}×` : ''}`}
                        onPointerDown={(e) => onClipPointerDown(e, clip)}
                      >
                        {hasThumb && <div className="clip-thumb" style={{ backgroundImage: `url(${asset!.thumbnail})` }} />}
                        {clip.kind === 'audio' && (
                          <Waveform
                            waveform={asset?.waveform}
                            inUs={clip.inUs}
                            spanUs={clip.durationUs * clip.speed}
                            totalUs={assetDuration}
                          />
                        )}
                        <div className="clip-content">
                          <span className="clip-icon">
                            <ClipKindIcon kind={clip.kind} />
                          </span>
                          {width > 46 && <span className="clip-name">{label}</span>}
                        </div>
                        {clip.speed !== 1 && width > 84 && <span className="clip-flag speed">{clip.speed}×</span>}
                        {keyCount > 0 && width > 64 && <span className="clip-flag kf">◆ {keyCount}</span>}
                        <div
                          className="clip-handle left"
                          title="拖动修剪入点"
                          onPointerDown={(e) => onTrimPointerDown(e, clip, 'start')}
                        >
                          <span />
                        </div>
                        <div
                          className="clip-handle right"
                          title="拖动修剪出点"
                          onPointerDown={(e) => onTrimPointerDown(e, clip, 'end')}
                        >
                          <span />
                        </div>
                      </div>
                    );
                  })}

                  {cuts.map(({ a, b, transition }) => {
                    const cutX = ((a.startUs + a.durationUs) / US) * pxPerSec;
                    if (!transition) {
                      return (
                        <button
                          key={`cut-${a.id}-${b.id}`}
                          className="cut-add"
                          style={{ left: cutX }}
                          title="在此剪切点添加叠化转场"
                          onClick={(e) => {
                            e.stopPropagation();
                            useEditorStore.getState().addTransitionAtCut(a.id, b.id, 'dissolve');
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                        >
                          <Plus size={12} />
                        </button>
                      );
                    }
                    const durPx = (transition.durationUs / US) * pxPerSec;
                    const badgeWidth = clamp(durPx, 26, 156);
                    const selected = selectedTransitionId === transition.id;
                    return (
                      <button
                        key={transition.id}
                        className={clsx('tl-transition', selected && 'selected')}
                        style={{ left: cutX, width: badgeWidth }}
                        title={`转场：${TRANSITION_LABELS[transition.type]} · ${(transition.durationUs / US).toFixed(2)}s（点击编辑）`}
                        onClick={(e) => {
                          e.stopPropagation();
                          useEditorStore.getState().selectTransition(transition.id);
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        <span className="tr-glyph" />
                        {badgeWidth >= 72 && <span className="tr-label">{TRANSITION_LABELS[transition.type]}</span>}
                      </button>
                    );
                  })}

                  {track.clips.length === 0 && clipCount > 0 && <div className="lane-hint">拖入素材到此处</div>}
                </div>
              </div>
            );
          })}

          <TimelinePlayhead pxPerSec={pxPerSec} />
        </div>

        {clipCount === 0 && (
          <div className="tl-empty-hint" style={{ left: HEAD_W + 24 }}>
            把素材拖到轨道上，或点击素材右侧的 ＋ 添加到时间线
          </div>
        )}
      </div>
    </section>
  );
}
