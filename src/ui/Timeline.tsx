import { createPortal } from 'react-dom';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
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
import type { Asset, Clip, Project, Track, Transition } from '../core/types';
import { TRANSITION_LABELS } from '../core/types';
import { US, clamp } from '../core/time';
import { canMoveClipToTrack, getProjectDuration, reorderTargetIndex } from '../core/project';
import { previewEngine } from '../engine/preview';
import { useClock } from '../engine/clock';
import { useExportStore } from '../engine/exporter';
import { useEditorStore } from '../store/editor';
import { ASSET_GRAB_MIME, ASSET_MIME } from './dnd';
import { ClipContextMenu } from './ClipContextMenu';
import { useElementSize } from './hooks';
import { isZoomGesture, zoomFactorFromWheel } from './zoom';

const HEAD_W = 160;
/** Breathing gutter between the sticky track-head rail and the time content (CapCut-style). */
const CONTENT_GAP = 16;
const CONTENT_LEFT = HEAD_W + CONTENT_GAP;
const RULER_H = 32;
const ROW_H = 56;
const ROW_GAP = 4;
const RULER_GAP = 4;
const BOTTOM_PAD = 8;

/** Subscribes only to the clock so 60fps playhead movement never re-renders the whole timeline. */
function TimelinePlayhead({ pxPerSec, disabled }: { pxPerSec: number; disabled?: boolean }) {
  const left = useClock((s) => CONTENT_LEFT + (s.timeUs / US) * pxPerSec);
  return (
    <div className={clsx('tl-playhead', disabled && 'disabled')} style={{ transform: `translateX(${left}px)` }}>
      <div className="tl-playhead-line" />
      <div className="tl-playhead-knob" />
    </div>
  );
}

/** Playhead marker inside the sticky ruler (drawn above the vertical playhead line). */
function RulerPlayhead({ pxPerSec, disabled }: { pxPerSec: number; disabled?: boolean }) {
  const left = useClock((s) => (s.timeUs / US) * pxPerSec);
  return (
    <div
      className={clsx('tl-ruler-playhead', disabled && 'disabled')}
      style={{ transform: `translateX(${left}px)` }}
    />
  );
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

function clipTimecode(durationUs: number, fps: number): string {
  const rate = fps > 0 ? Math.round(fps) : 30;
  const totalFrames = Math.max(0, Math.round((durationUs / US) * rate));
  const ff = totalFrames % rate;
  const totalSec = Math.floor(totalFrames / rate);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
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

interface DragView {
  clipId: string;
  /** `drag`: floating under the pointer. `settle`: easing back into its committed slot. */
  phase: 'drag' | 'settle';
  /** Timeline position the pointer is holding the clip at. */
  ghostStartUs: number;
  /** Viewport position of the floating ghost (fixed overlay, can leave the timeline entirely). */
  leftPx?: number;
  topPx?: number;
}

export function Timeline() {
  const project = useEditorStore((s) => s.project);
  const assets = useEditorStore((s) => s.assets);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedClipIds = useEditorStore((s) => s.selectedClipIds);
  const selectedTransitionId = useEditorStore((s) => s.selectedTransitionId);
  const pxPerSec = useEditorStore((s) => s.zoom);
  const snapEnabled = useEditorStore((s) => s.snapEnabled);
  const [scrollRef, size] = useElementSize<HTMLDivElement>();
  const [dropTrackId, setDropTrackId] = useState<string | null>(null);
  const [dragView, setDragView] = useState<DragView | null>(null);
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const [clipMenu, setClipMenu] = useState<{ clipId: string; x: number; y: number } | null>(null);

  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    },
    [],
  );

  const assetById = useMemo(() => {
    const map = new Map<string, Asset>();
    for (const asset of assets) map.set(asset.id, asset);
    return map;
  }, [assets]);

  const tracks = project.tracks;
  const contentWidth = Math.max(280, size.width - CONTENT_LEFT, (Math.max(getProjectDuration(project) / US + 6, 10)) * pxPerSec);
  const contentHeight = RULER_H + RULER_GAP + tracks.length * (ROW_H + ROW_GAP) + BOTTOM_PAD;
  const ticks = useMemo(() => buildRulerTicks(contentWidth, pxPerSec), [contentWidth, pxPerSec]);
  const clipCount = tracks.reduce((n, t) => n + t.clips.length, 0);
  const timelineEmpty = clipCount === 0;

  // An empty timeline always parks the playhead at the start and keeps it locked.
  useEffect(() => {
    if (timelineEmpty && useClock.getState().timeUs !== 0) previewEngine.seekTo(0);
  }, [timelineEmpty]);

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
      el.scrollLeft = Math.max(0, wheelAnchor.timeSec * pxPerSec + CONTENT_LEFT - wheelAnchor.viewX);
      return;
    }
    const tSec = useClock.getState().timeUs / US;
    const viewX = tSec * prev + CONTENT_LEFT - el.scrollLeft;
    el.scrollLeft = Math.max(0, tSec * pxPerSec + CONTENT_LEFT - viewX);
  }, [pxPerSec, scrollRef]);

  // ---- Wheel: Ctrl/⌘ + wheel zooms; plain wheel pans the timeline horizontally ----
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (isZoomGesture(e)) {
        e.preventDefault();
        const store = useEditorStore.getState();
        const current = store.zoom;
        const next = clamp(Math.round(current * zoomFactorFromWheel(e)), 16, 260);
        if (next === current) return;
        const rect = el.getBoundingClientRect();
        const viewX = e.clientX - rect.left;
        wheelAnchorRef.current = {
          timeSec: (viewX + el.scrollLeft - CONTENT_LEFT) / current,
          viewX,
        };
        store.setZoom(next);
        return;
      }
      // Plain wheel / trackpad scroll slides the clips forward and back under the viewport.
      // A vertical wheel is treated as horizontal scrolling, matching CapCut's timeline feel.
      const axis = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const px = e.deltaMode === 1 ? axis * 16 : e.deltaMode === 2 ? axis * 400 : axis;
      const hasHorizontalOverflow = el.scrollWidth > el.clientWidth + 1;
      if (!hasHorizontalOverflow || px === 0) return;
      e.preventDefault();
      el.scrollLeft += px;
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
      const x = CONTENT_LEFT + (state.timeUs / US) * pxPerSec;
      const viewStart = el.scrollLeft + CONTENT_LEFT;
      const viewEnd = el.scrollLeft + el.clientWidth;
      if (x > viewEnd - 48 || x < viewStart) {
        el.scrollLeft = Math.max(0, x - CONTENT_LEFT - 64);
      }
    });
  }, [pxPerSec, scrollRef]);

  // ---- Snapping ---------------------------------------------------------
  const collectSnapTargets = (
    excludeClipId?: string,
    project: Project = useEditorStore.getState().project,
  ): number[] => {
    const targets: number[] = [0, useClock.getState().timeUs];
    for (const track of project.tracks) {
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
      if (max <= 0) {
        previewEngine.seekTo(0);
        return;
      }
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
    if (getProjectDuration(useEditorStore.getState().project) <= 0) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    beginScrub(e.clientX, rect.left);
  };

  /** Drag-selection marquee over clips; a plain click (no drag) seeks when `scrubOnClick`. */
  const beginMarqueeSession = (
    startX: number,
    startY: number,
    originLeft: number,
    scrubOnClick: boolean,
  ) => {
    const marqueeRect = (x: number, y: number) => ({
      left: Math.min(startX, x),
      top: Math.min(startY, y),
      width: Math.abs(x - startX),
      height: Math.abs(y - startY),
    });
    const selectInRect = (rect: { left: number; top: number; width: number; height: number }): string[] => {
      const right = rect.left + rect.width;
      const bottom = rect.top + rect.height;
      const ids: string[] = [];
      document.querySelectorAll<HTMLElement>('.tl-lane .tl-clip').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.right < rect.left || r.left > right || r.bottom < rect.top || r.top > bottom) return;
        const id = el.dataset.clipId;
        if (id) ids.push(id);
      });
      return ids;
    };
    let marqueeStarted = false;
    const move = (ev: PointerEvent) => {
      if (!marqueeStarted) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        marqueeStarted = true;
      }
      const rect = marqueeRect(ev.clientX, ev.clientY);
      setMarquee(rect);
      useEditorStore.getState().selectClips(selectInRect(rect));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
    };
    const up = (ev: PointerEvent) => {
      cleanup();
      if (marqueeStarted) {
        useEditorStore.getState().selectClips(selectInRect(marqueeRect(ev.clientX, ev.clientY)));
        setMarquee(null);
        return;
      }
      // Simple click: clear selection and seek without attaching a lingering scrub listener.
      useEditorStore.getState().clearSelection();
      if (scrubOnClick) {
        const state = useEditorStore.getState();
        const max = Math.max(0, getProjectDuration(state.project));
        if (max <= 0) previewEngine.seekTo(0);
        else previewEngine.seekTo(clamp(((ev.clientX - originLeft) / pxPerSec) * US, 0, max));
      }
    };
    const cancel = () => {
      cleanup();
      setMarquee(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };

  const onLanePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target !== e.currentTarget) return;
    if (getProjectDuration(useEditorStore.getState().project) <= 0) return;
    beginMarqueeSession(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect().left, true);
  };

  const onContentPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (getProjectDuration(useEditorStore.getState().project) <= 0) return;
    const target = e.target as HTMLElement;
    if (
      target.closest(
        '.tl-clip, .tl-ruler, .tl-head, .tl-corner, .tl-lane, button, .tl-playhead, .tl-marquee, .tl-transition',
      )
    ) {
      return;
    }
    beginMarqueeSession(e.clientX, e.clientY, 0, false);
  };

  // ---- Clip dragging & trimming -----------------------------------------
  const onClipPointerDown = (e: ReactPointerEvent<HTMLDivElement>, clip: Clip) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.clip-handle')) return;
    e.stopPropagation();
    setDragView(null);
    const store = useEditorStore.getState();
    store.selectClip(clip.id);
    const laneEl = (e.currentTarget as HTMLElement).closest('.tl-lane') as HTMLElement | null;
    if (!laneEl) return;
    const clipRect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const grabOffsetX = e.clientX - clipRect.left;
    const grabOffsetY = e.clientY - clipRect.top;
    const startScrollLeft = scrollRef.current?.scrollLeft ?? 0;
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startUs0 = clip.startUs;
    const durUs = clip.durationUs;
    const baseProject = store.project;
    const findClipTrack = (project: Project, clipId: string) =>
      project.tracks.find((t) => t.clips.some((c) => c.id === clipId));
    const snapshotLayout = (project: Project, tid: string) => {
      const track = project.tracks.find((t) => t.id === tid);
      const layout = track
        ? [...track.clips]
            .sort((a, b) => a.startUs - b.startUs)
            .map((c) => ({ id: c.id, startUs: c.startUs, durationUs: c.durationUs }))
        : [];
      return { layout, index: Math.max(0, layout.findIndex((c) => c.id === clip.id)) };
    };
    // Snapshot the track layout once so reorder decisions stay stable while clips swap.
    const dragTrack = findClipTrack(baseProject, clip.id);
    if (!dragTrack) return;
    const initialTrackId = dragTrack.id;
    let trackId = initialTrackId;
    const initial = snapshotLayout(baseProject, trackId);
    let layout = initial.layout;
    let originalIndex = initial.index;
    let reorderIndex = originalIndex;
    // Once the clip leaves its original lane (other lane or off-track), the project is
    // recomputed from the gesture's base project on every move so previews stay deterministic
    // and hovering away never leaves splits or gaps behind.
    let previewFromBase = false;
    let dragging = false;
    let latestClientX = e.clientX;
    let latestClientY = e.clientY;
    let ghostStartUs = startUs0;
    let rafId = 0;

    const pointerTimeUs = (clientX: number): number => {
      const scrolled = (scrollRef.current?.scrollLeft ?? startScrollLeft) - startScrollLeft;
      const dxUs = ((clientX - startClientX + scrolled) / pxPerSec) * US;
      return Math.max(0, startUs0 + dxUs);
    };

    const snapGhost = (rawUs: number, project: Project): number => {
      const state = useEditorStore.getState();
      if (!state.snapEnabled) return rawUs;
      const targets = collectSnapTargets(clip.id, project);
      const threshold = (8 / pxPerSec) * US;
      let best = rawUs;
      let bestDist = threshold;
      for (const target of targets) {
        const dStart = Math.abs(rawUs - target);
        if (dStart < bestDist) {
          bestDist = dStart;
          best = target;
        }
        const dEnd = Math.abs(rawUs + durUs - target);
        if (dEnd < bestDist) {
          bestDist = dEnd;
          best = target - durUs;
        }
      }
      return Math.max(0, best);
    };

    /** Finds the lane under the pointer, tolerating the small gap between track rows. */
    const findLaneAt = (clientX: number, clientY: number): HTMLElement | null => {
      const hit = document.elementFromPoint(clientX, clientY);
      const direct = (hit as HTMLElement | null)?.closest?.('.tl-lane') as HTMLElement | null;
      if (direct) return direct;
      const lanes = scrollRef.current?.querySelectorAll<HTMLElement>('.tl-lane') ?? [];
      let best: HTMLElement | null = null;
      let bestDist = ROW_GAP + 8;
      for (const lane of lanes) {
        const rect = lane.getBoundingClientRect();
        if (clientX < rect.left || clientX > rect.right) continue;
        const dist = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
        if (dist <= bestDist) {
          bestDist = dist;
          best = lane;
        }
      }
      return best;
    };

    /** Clip under the pointer on the given lane (the floating ghost ignores pointer events). */
    const hoveredClipAt = (clientX: number, clientY: number, lane: HTMLElement): string | null => {
      const hit = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
      const clipEl = hit?.closest?.('.tl-clip') as HTMLElement | null;
      if (!clipEl || clipEl.closest('.tl-lane') !== lane) return null;
      const hoveredId = clipEl.dataset.clipId;
      return hoveredId && hoveredId !== clip.id ? hoveredId : null;
    };

    /** Drive the floating clip from the pointer; swaps trigger when it reaches a neighbour. */
    const updateDrag = (clientX: number, clientY: number) => {
      const lane = findLaneAt(clientX, clientY);
      const laneTrackId = lane?.dataset.trackId;
      let hoveredClipId: string | null = null;
      const baseClip = findClipTrack(baseProject, clip.id);
      if (lane && laneTrackId) {
        const laneTrack = baseProject.tracks.find((t) => t.id === laneTrackId);
        const movingClip = baseClip?.clips.find((c) => c.id === clip.id);
        if (laneTrack && movingClip && canMoveClipToTrack(movingClip, laneTrack)) {
          if (laneTrackId !== trackId) {
            trackId = laneTrackId;
            if (trackId !== initialTrackId) previewFromBase = true;
          }
          hoveredClipId = hoveredClipAt(clientX, clientY, lane);
          // Dragging a later clip onto an earlier clip on the same track previews as an
          // insert-before gap (the hovered clip and later clips shift back), while earlier
          // clips dragged forward keep the familiar swap reorder.
          if (hoveredClipId && laneTrackId === initialTrackId) {
            const baseTrack = baseProject.tracks.find((t) => t.id === initialTrackId);
            const hoveredClip = baseTrack?.clips.find((c) => c.id === hoveredClipId);
            const movingClip = baseClip?.clips.find((c) => c.id === clip.id);
            if (hoveredClip && movingClip && movingClip.startUs > hoveredClip.startUs) previewFromBase = true;
          }
        } else {
          // Incompatible lane: fall back to the current track at the pointer's time.
          previewFromBase = true;
        }
      } else {
        // Off the track area: the clip floats freely and returns to the current track on release.
        previewFromBase = true;
      }

      const rawGhost = pointerTimeUs(clientX);
      if (previewFromBase) {
        ghostStartUs = Math.round(snapGhost(rawGhost, baseProject));
        // Hovering a clip opens a gap right before it for the dragged clip.
        const hoveredBase = hoveredClipId
          ? baseProject.tracks.flatMap((t) => t.clips).find((c) => c.id === hoveredClipId)
          : undefined;
        const movingBase = baseClip?.clips.find((c) => c.id === clip.id);
        const allowBeforeHovered =
          Boolean(hoveredClipId) &&
          (trackId !== initialTrackId ||
            Boolean(hoveredBase && movingBase && movingBase.startUs > hoveredBase.startUs));
        const beforeClipId = allowBeforeHovered ? hoveredClipId ?? undefined : undefined;
        useEditorStore.getState().previewClipMoveLive(
          clip.id,
          trackId,
          ghostStartUs,
          beforeClipId ? { beforeClipId } : { mode: 'auto' },
        );
        setDragView({
          clipId: clip.id,
          phase: 'drag',
          ghostStartUs,
          leftPx: clientX - grabOffsetX,
          topPx: clientY - grabOffsetY,
        });
        return;
      }

      const targetIndex = layout.length ? reorderTargetIndex(layout, clip.id, rawGhost) : originalIndex;
      if (targetIndex >= 0 && targetIndex !== reorderIndex) {
        useEditorStore.getState().reorderClipLive(clip.id, targetIndex);
        reorderIndex = targetIndex;
      }
      let shownGhost = rawGhost;
      if (reorderIndex === originalIndex) {
        // Inside its own gap the clip still snaps to edges / the playhead.
        shownGhost = snapGhost(rawGhost, useEditorStore.getState().project);
      }
      ghostStartUs = Math.round(shownGhost);
      setDragView({
        clipId: clip.id,
        phase: 'drag',
        ghostStartUs,
        leftPx: clientX - grabOffsetX,
        topPx: clientY - grabOffsetY,
      });
    };

    /** Gently scroll the timeline when the pointer is held near a viewport edge. */
    const tickAutoScroll = () => {
      if (!dragging) return;
      const el = scrollRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        const leftEdge = rect.left + CONTENT_LEFT + 44;
        const rightEdge = rect.right - 44;
        let speed = 0;
        if (latestClientX < leftEdge) speed = -clamp((leftEdge - latestClientX) / 44, 0, 1) * 14;
        else if (latestClientX > rightEdge) speed = clamp((latestClientX - rightEdge) / 44, 0, 1) * 14;
        if (speed !== 0) {
          const before = el.scrollLeft;
          el.scrollLeft = Math.max(0, before + speed);
          if (el.scrollLeft !== before) updateDrag(latestClientX, latestClientY);
        }
      }
      rafId = requestAnimationFrame(tickAutoScroll);
    };

    const move = (ev: PointerEvent) => {
      // Releasing the mouse outside the browser window can drop pointerup entirely; as soon
      // as the pointer exits the viewport, commit the drag so the clip never stays hidden.
      if (
        ev.clientX <= 0 ||
        ev.clientY <= 0 ||
        ev.clientX >= window.innerWidth - 1 ||
        ev.clientY >= window.innerHeight - 1
      ) {
        cleanup();
        if (dragging) finishDrag();
        return;
      }
      latestClientX = ev.clientX;
      latestClientY = ev.clientY;
      const dx = ev.clientX - startClientX;
      const dy = ev.clientY - startClientY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < 4) return;
        dragging = true;
        store.beginGesture();
        rafId = requestAnimationFrame(tickAutoScroll);
      }
      updateDrag(ev.clientX, ev.clientY);
    };

    const finishDrag = () => {
      const state = useEditorStore.getState();
      // Cross-track/off-track previews are already committed from the base project;
      // same-track drags commit their free position inside the original gap (swapped
      // slots are already stored in the project).
      if (!previewFromBase && reorderIndex === originalIndex) {
        state.moveClipLive(clip.id, ghostStartUs);
      }
      state.endGesture();
      setDragView(null);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('pointerout', onPointerOut);
      window.removeEventListener('blur', onBlur);
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
    const up = () => {
      cleanup();
      // A simple click only selects the clip (done on pointerdown); the playhead
      // moves only when clicking the ruler or empty lane area outside clips.
      if (dragging) finishDrag();
    };
    const cancel = () => {
      cleanup();
      if (dragging) finishDrag();
    };
    // Leaving the browser window (pointerout with no related target) while dragging ends the
    // gesture at the last valid position instead of stranding the clip in a hidden drag state.
    const onPointerOut = (ev: PointerEvent) => {
      if (ev.relatedTarget) return;
      if (dragging) cancel();
    };
    const onBlur = () => cancel();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('pointerout', onPointerOut);
    window.addEventListener('blur', onBlur);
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

  // ---- Clip context menu -------------------------------------------------
  const openClipMenu = (e: ReactMouseEvent<HTMLDivElement>, clip: Clip) => {
    e.preventDefault();
    e.stopPropagation();
    useEditorStore.getState().selectClip(clip.id);
    setClipMenu({ clipId: clip.id, x: e.clientX, y: e.clientY });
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
    // Hovering a clip on this track reserves a gap of the dragged clip's duration before it
    // (the hovered clip and later clips move back) instead of splitting it.
    const hit = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const hitClipEl = hit?.closest?.('.tl-clip') as HTMLElement | null;
    const hitLaneEl = hitClipEl?.closest?.('.tl-lane') as HTMLElement | null;
    const beforeClipId =
      hitClipEl && hitLaneEl?.dataset.trackId === track.id ? hitClipEl.dataset.clipId : undefined;
    // Main video is a magnetic track: an empty track starts at 0, and a drop in free space
    // snaps to the nearest clip boundary so appending never leaves a gap before the new clip.
    const mainVideo = track.kind === 'video';
    // An empty track (main, overlay, text or audio) always starts at the very beginning so the
    // drop never leaves a stray gap caused by the pointer offset inside the dragged card.
    const emptyTrack = track.clips.length === 0;
    // Anchor the new clip to the dragged card's left edge instead of the pointer inside it.
    const grabOffset = Number(e.dataTransfer.getData(ASSET_GRAB_MIME)) || 0;
    const dropClientX = e.clientX - grabOffset;
    let timeUs = emptyTrack ? 0 : Math.max(0, ((dropClientX - rect.left) / pxPerSec) * US);
    if (!beforeClipId && !emptyTrack && useEditorStore.getState().snapEnabled) {
      timeUs = Math.max(0, snapRaw(timeUs, collectSnapTargets(), (8 / pxPerSec) * US));
    }
    if (!beforeClipId && mainVideo && track.clips.length > 0) {
      const insideClip = track.clips.some((c) => timeUs > c.startUs && timeUs < c.startUs + c.durationUs);
      if (!insideClip) {
        let best = 0;
        let bestDist = Math.abs(timeUs);
        for (const c of track.clips) {
          for (const edge of [c.startUs, c.startUs + c.durationUs]) {
            const dist = Math.abs(timeUs - edge);
            if (dist < bestDist) {
              bestDist = dist;
              best = edge;
            }
          }
        }
        timeUs = best;
      }
    }
    useEditorStore.getState().insertAssetToTimeline(assetId, {
      atUs: Math.round(timeUs),
      trackId: track.id,
      beforeClipId,
    });
  };

  // ---- Toolbar actions ---------------------------------------------------
  const store = useEditorStore.getState();
  const fitZoom = () => {
    const durSec = Math.max(1, getProjectDuration(useEditorStore.getState().project) / US + 1);
    const available = Math.max(200, size.width - CONTENT_LEFT - 32);
    useEditorStore.getState().setZoom(clamp(available / durSec, 16, 260));
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
  };

  const dragGhostClip =
    dragView?.phase === 'drag'
      ? project.tracks.flatMap((track) => track.clips).find((clip) => clip.id === dragView.clipId)
      : undefined;
  const dragGhostAsset = dragGhostClip?.assetId ? assetById.get(dragGhostClip.assetId) : undefined;
  const dragGhostWidth = dragGhostClip ? Math.max(8, (dragGhostClip.durationUs / US) * pxPerSec) : 0;

  return (
    <>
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
            disabled={selectedClipIds.length === 0 && !selectedClipId && !selectedTransitionId}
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
        <div
          className="tl-content"
          style={{ width: CONTENT_LEFT + contentWidth, height: contentHeight }}
          onPointerDown={onContentPointerDown}
        >
          <div className="tl-ruler-row" style={{ height: RULER_H, marginBottom: RULER_GAP }}>
            <div className="tl-corner" style={{ width: HEAD_W, height: RULER_H }}>
              <span className="corner-label">轨道</span>
              <div className="corner-actions">
                <button
                  className="corner-btn"
                  title="新建叠加轨道（可把图片从素材库拖到该轨道或预览画面）"
                  onClick={() => useEditorStore.getState().addOverlayTrack()}
                >
                  <Layers size={14} />
                </button>
                <button className="corner-btn" title="添加文字片段" onClick={() => useEditorStore.getState().addText()}>
                  <Type size={14} />
                </button>
              </div>
            </div>
            <div
              className={clsx('tl-ruler', timelineEmpty && 'disabled')}
              style={{ width: contentWidth, height: RULER_H }}
              onPointerDown={onRulerPointerDown}
            >
              {ticks.map((tick, i) =>
                tick.major ? (
                  <div className="tick major" key={i} style={{ left: tick.x }}>
                    {tick.label && <span className="tick-label">{tick.label}</span>}
                  </div>
                ) : (
                  <div className="tick minor" key={i} style={{ left: tick.x }} />
                ),
              )}
              <RulerPlayhead pxPerSec={pxPerSec} disabled={timelineEmpty} />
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
                    {track.kind === 'overlay' && (
                      <button
                        className="head-btn danger"
                        title="删除叠加轨道"
                        onClick={() => useEditorStore.getState().deleteTrack(track.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>

                <div
                  className={clsx(
                    'tl-lane',
                    `lane-${track.kind}`,
                    timelineEmpty && 'disabled',
                    dropTrackId === track.id && 'drop-target',
                    (laneHidden || laneMuted) && 'flag-off',
                    dragView && 'drag-active',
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
                    const activeDrag = dragView && dragView.clipId === clip.id ? dragView : null;
                    const dragging = activeDrag?.phase === 'drag';
                    const settling = activeDrag?.phase === 'settle';
                    if (dragging) return null;
                    const left = (clip.startUs / US) * pxPerSec;
                    const width = Math.max(8, (clip.durationUs / US) * pxPerSec);
                    const selected = selectedClipId === clip.id || selectedClipIds.includes(clip.id);
                    const hasThumb = Boolean(asset?.thumbnail) && (clip.kind === 'video' || clip.kind === 'image');
                    const keyCount = (Object.values(clip.keyframes) as Array<Array<unknown> | undefined>).reduce(
                      (n, list) => n + (list?.length ?? 0),
                      0,
                    );
                    const label = clipLabel(clip, asset);
                    const assetDuration = asset && asset.durationUs > 0 ? asset.durationUs : 0;
                    const timecode = clipTimecode(clip.durationUs, project.fps);
                    return (
                      <div
                        key={clip.id}
                        className={clsx(
                          'tl-clip',
                          `kind-${clip.kind}`,
                          selected && 'selected',
                          dragging && 'dragging',
                          settling && 'settling',
                        )}
                        style={{ left, width }}
                        data-clip-id={clip.id}
                        title={`${label} · 时长 ${(clip.durationUs / US).toFixed(2)}s${clip.speed !== 1 ? ` · ${clip.speed}×` : ''}`}
                        onPointerDown={(e) => onClipPointerDown(e, clip)}
                        onContextMenu={(e) => openClipMenu(e, clip)}
                      >
                        {hasThumb && (
                          <div className="clip-thumb" style={{ backgroundImage: `url(${asset!.thumbnail})` }} />
                        )}
                        {clip.kind === 'audio' && (
                          <Waveform
                            waveform={asset?.waveform}
                            inUs={clip.inUs}
                            spanUs={clip.durationUs * clip.speed}
                            totalUs={assetDuration}
                          />
                        )}
                        <div className="clip-topbar">
                          <span className="clip-title">{label}</span>
                          <span className="clip-duration">{timecode}</span>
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

          <TimelinePlayhead pxPerSec={pxPerSec} disabled={timelineEmpty} />
        </div>

        {clipCount === 0 && (
          <div
            className="tl-empty-hint"
            style={{
              left: CONTENT_LEFT + 24,
              top: RULER_H + RULER_GAP + ROW_H / 2,
              transform: 'translateY(-50%)',
            }}
          >
            把素材拖到轨道上，或点击素材右侧的 ＋ 添加到时间线
          </div>
        )}
      </div>

      {clipMenu && (
        <ClipContextMenu
          key={clipMenu.clipId}
          clipId={clipMenu.clipId}
          x={clipMenu.x}
          y={clipMenu.y}
          onClose={() => setClipMenu(null)}
        />
      )}
    </section>
    {dragView?.phase === 'drag' &&
      dragGhostClip &&
      createPortal(
        <div
          className={clsx('tl-clip', 'tl-drag-ghost', 'dragging', `kind-${dragGhostClip.kind}`)}
          data-clip-id={dragGhostClip.id}
          style={{ left: dragView.leftPx ?? 0, top: dragView.topPx ?? 0, width: dragGhostWidth, height: ROW_H }}
        >
          {dragGhostAsset?.thumbnail && (dragGhostClip.kind === 'video' || dragGhostClip.kind === 'image') && (
            <div className="clip-thumb" style={{ backgroundImage: `url(${dragGhostAsset.thumbnail})` }} />
          )}
          <div className="clip-topbar">
            <span className="clip-title">{clipLabel(dragGhostClip, dragGhostAsset)}</span>
            <span className="clip-duration">{clipTimecode(dragGhostClip.durationUs, project.fps)}</span>
          </div>
        </div>,
        document.body,
      )}
      {marquee &&
        createPortal(
          <div
            className="tl-marquee"
            style={{ left: marquee.left, top: marquee.top, width: marquee.width, height: marquee.height }}
          />,
          document.body,
        )}
    </>
  );
}
