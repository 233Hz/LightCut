import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  ImagePlus,
  Loader2,
  Pause,
  Play,
  RotateCcw,
} from 'lucide-react';
import clsx from 'clsx';
import { US, clamp, formatTimecode } from '../core/time';
import type { Project } from '../core/types';
import { findClip, getProjectDuration } from '../core/project';
import { buildTransitionIndex, getActiveWindow, getEntry } from '../core/scene';
import { sampleProp } from '../core/animation';
import { clipBaseBox } from '../core/render';
import { previewEngine } from '../engine/preview';
import { useClock } from '../engine/clock';
import { useEditorStore } from '../store/editor';
import { useElementSize, usePausedPlayhead } from './hooks';
import { ASSET_IMAGE_MIME, ASSET_MIME } from './dnd';
import { isZoomGesture, zoomFactorFromWheel } from './zoom';

const MIN_CLIP_SCALE = 0.1;
const MAX_CLIP_SCALE = 4;

function CurrentTimecode({ fps }: { fps: number }) {
  const timeUs = useClock((s) => s.timeUs);
  return <span className="tc-now">{formatTimecode(timeUs, fps)}</span>;
}

function PlayButton({ disabled }: { disabled: boolean }) {
  const playing = useClock((s) => s.playing);
  const buffering = useClock((s) => s.buffering);
  return (
    <button
      className={clsx('play-btn', playing && 'playing')}
      disabled={disabled}
      title={disabled ? '时间线为空' : buffering ? '正在缓冲…' : playing ? '暂停 (空格)' : '播放 (空格)'}
      aria-label={playing ? '暂停' : '播放'}
      onClick={() => previewEngine.togglePlay()}
    >
      {buffering ? <Loader2 size={18} className="spin" /> : playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
    </button>
  );
}

function TransportBar() {
  const project = useEditorStore((s) => s.project);
  const durationUs = getProjectDuration(project);
  const empty = project.tracks.every((track) => track.clips.length === 0);
  const fps = project.fps;
  return (
    <div className="transport">
      <div className="transport-time" title="当前时间码 / 时间线总时长">
        <CurrentTimecode fps={fps} />
        <span className="tc-sep">/</span>
        <span className="tc-total">{formatTimecode(durationUs, fps)}</span>
      </div>
      <div className="transport-controls">
        <button className="tbtn" disabled={empty} title="回到开头 (Home)" aria-label="回到开头" onClick={() => previewEngine.seekTo(0)}>
          <ChevronFirst size={16} />
        </button>
        <button className="tbtn" disabled={empty} title="上一帧 (←)" aria-label="上一帧" onClick={() => previewEngine.stepFrame(-1)}>
          <ChevronLeft size={16} />
        </button>
        <PlayButton disabled={empty} />
        <button className="tbtn" disabled={empty} title="下一帧 (→)" aria-label="下一帧" onClick={() => previewEngine.stepFrame(1)}>
          <ChevronRight size={16} />
        </button>
        <button
          className="tbtn"
          disabled={empty}
          title="跳到结尾 (End)"
          aria-label="跳到结尾"
          onClick={() => {
            const end = getProjectDuration(useEditorStore.getState().project);
            previewEngine.seekTo(Math.max(0, end - 1));
          }}
        >
          <ChevronLast size={16} />
        </button>
      </div>
      <div className="transport-meta">
        <span className="meta-chip">{project.width}×{project.height}</span>
        <span className="meta-chip">{fps} fps</span>
      </div>
    </div>
  );
}

interface DragSession {
  beginGesture: () => void;
  applyProps: (patch: Partial<Record<string, number>>) => void;
  endGesture: () => void;
}

function runPointerDrag(onMove: (ev: PointerEvent) => void, onEnd: () => void): void {
  const move = (ev: PointerEvent) => onMove(ev);
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    onEnd();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

function SelectionOverlay({ frameW, frameH, project }: { frameW: number; frameH: number; project: Project }) {
  const assets = useEditorStore((s) => s.assets);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const playhead = usePausedPlayhead();
  const [dragging, setDragging] = useState(false);

  if (!selectedClipId || playhead === null) return null;
  const found = findClip(project, selectedClipId);
  if (!found) return null;
  const { clip } = found;
  if (clip.kind === 'audio') return null;
  const index = buildTransitionIndex(project);
  const entry = getEntry(index, clip.id);
  const win = getActiveWindow(clip, entry);
  if (playhead < win.startUs || playhead >= win.endUs) return null;

  const local = clamp(playhead - clip.startUs, 0, clip.durationUs);
  const asset = clip.assetId ? assets.find((a) => a.id === clip.assetId) : undefined;
  const natural = asset && asset.width > 0 && asset.height > 0 ? { width: asset.width, height: asset.height } : undefined;
  const base = clipBaseBox(clip, project, natural);
  const x = sampleProp(clip, 'x', local);
  const y = sampleProp(clip, 'y', local);
  const scale = Math.max(0.01, sampleProp(clip, 'scale', local));
  const rotation = sampleProp(clip, 'rotation', local);
  const sx = frameW / project.width;
  const sy = frameH / project.height;
  const boxW = Math.max(12, base.width * scale * sx);
  const boxH = Math.max(12, base.height * scale * sy);
  const cx = frameW / 2 + x * sx;
  const cy = frameH / 2 + y * sy;

  const getFrameRect = (el: Element | null) => el?.closest('.preview-frame')?.getBoundingClientRect() ?? null;

  const onMoveStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const store = useEditorStore.getState();
    const rect = getFrameRect(e.currentTarget);
    if (!rect) return;
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const x0 = x;
    const y0 = y;
    const projPerPxX = project.width / frameW;
    const projPerPxY = project.height / frameH;
    let began = false;
    setDragging(true);
    runPointerDrag(
      (ev) => {
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (!began) {
          if (Math.hypot(dx, dy) < 3) return;
          began = true;
          store.beginGesture();
        }
        store.applyProps(clip.id, {
          x: Math.round(x0 + dx * projPerPxX),
          y: Math.round(y0 + dy * projPerPxY),
        });
      },
      () => {
        setDragging(false);
        if (began) store.endGesture();
      },
    );
  };

  const onScaleStart = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const store = useEditorStore.getState();
    const frameRect = getFrameRect(e.currentTarget);
    if (!frameRect) return;
    const centerX = frameRect.left + cx;
    const centerY = frameRect.top + cy;
    const startDist = Math.hypot(e.clientX - centerX, e.clientY - centerY) || 1;
    const scale0 = scale;
    let began = false;
    setDragging(true);
    runPointerDrag(
      (ev) => {
        const dist = Math.hypot(ev.clientX - centerX, ev.clientY - centerY);
        if (!began) {
          if (Math.abs(dist - startDist) < 1.5) return;
          began = true;
          store.beginGesture();
        }
        const next = clamp((scale0 * dist) / startDist, 0.05, 12);
        store.applyProps(clip.id, { scale: Math.round(next * 100) / 100 });
      },
      () => {
        setDragging(false);
        if (began) store.endGesture();
      },
    );
  };

  const onRotateStart = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const store = useEditorStore.getState();
    const frameRect = getFrameRect(e.currentTarget);
    if (!frameRect) return;
    const centerX = frameRect.left + cx;
    const centerY = frameRect.top + cy;
    const startAngle = Math.atan2(e.clientY - centerY, e.clientX - centerX);
    const rot0 = rotation;
    let began = false;
    setDragging(true);
    runPointerDrag(
      (ev) => {
        const angle = Math.atan2(ev.clientY - centerY, ev.clientX - centerX);
        let deg = rot0 + ((angle - startAngle) * 180) / Math.PI;
        deg = ((((deg + 180) % 360) + 360) % 360) - 180;
        if (!began) {
          if (Math.abs(deg - rot0) < 0.6) return;
          began = true;
          store.beginGesture();
        }
        store.applyProps(clip.id, { rotation: Math.round(deg) });
      },
      () => {
        setDragging(false);
        if (began) store.endGesture();
      },
    );
  };

  return (
    <div className="ov-layer">
      <div
        className={clsx('ov-box', dragging && 'dragging', clip.kind === 'text' && 'is-text')}
        style={{
          left: cx,
          top: cy,
          width: boxW,
          height: boxH,
          transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
        }}
        title="拖动移动位置"
        onPointerDown={onMoveStart}
      >
        <span className="ov-handle nw" title="拖动缩放" onPointerDown={onScaleStart} />
        <span className="ov-handle ne" title="拖动缩放" onPointerDown={onScaleStart} />
        <span className="ov-handle se" title="拖动缩放" onPointerDown={onScaleStart} />
        <span className="ov-handle sw" title="拖动缩放" onPointerDown={onScaleStart} />
        <span className="ov-rotate" title="拖动旋转" onPointerDown={onRotateStart}>
          <RotateCcw size={12} />
        </span>
      </div>
    </div>
  );
}

export function PreviewPanel() {
  const project = useEditorStore((s) => s.project);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageRef, stageSize] = useElementSize<HTMLDivElement>();
  const [assetDragOver, setAssetDragOver] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    previewEngine.attach(canvas);
    return () => previewEngine.detach();
  }, []);

  // ---- Ctrl/⌘ + wheel scales the selected visual clip (not the browser page) ----
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let gestureActive = false;
    let gestureTimer: number | null = null;

    const endGestureSoon = () => {
      if (gestureTimer !== null) window.clearTimeout(gestureTimer);
      gestureTimer = window.setTimeout(() => {
        gestureTimer = null;
        if (gestureActive) {
          gestureActive = false;
          useEditorStore.getState().endGesture();
        }
      }, 350);
    };

    const onWheel = (e: WheelEvent) => {
      if (!isZoomGesture(e)) return;
      e.preventDefault();
      const store = useEditorStore.getState();
      const clipId = store.selectedClipId;
      if (!clipId) return;
      const found = findClip(store.project, clipId);
      if (!found || found.clip.kind === 'audio') return;
      const { clip } = found;
      const playhead = useClock.getState().timeUs;
      const local = clamp(playhead - clip.startUs, 0, clip.durationUs);
      const current = sampleProp(clip, 'scale', local);
      const next = clamp(Math.round(current * zoomFactorFromWheel(e) * 100) / 100, MIN_CLIP_SCALE, MAX_CLIP_SCALE);
      if (Math.abs(next - current) < 0.0005) return;
      if (!gestureActive) {
        gestureActive = true;
        store.beginGesture();
      }
      useEditorStore.getState().applyProps(clip.id, { scale: next });
      endGestureSoon();
    };

    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      stage.removeEventListener('wheel', onWheel);
      if (gestureTimer !== null) {
        window.clearTimeout(gestureTimer);
        gestureTimer = null;
      }
      if (gestureActive) {
        gestureActive = false;
        useEditorStore.getState().endGesture();
      }
    };
  }, [stageRef]);

  const frame = useMemo(() => {
    const ar = project.width / project.height;
    if (stageSize.width < 10 || stageSize.height < 10) {
      const w = 640;
      return { w, h: Math.round(w / ar) };
    }
    const maxW = Math.max(120, stageSize.width - 16);
    const maxH = Math.max(90, stageSize.height - 12);
    let w = maxW;
    let h = w / ar;
    if (h > maxH) {
      h = maxH;
      w = h * ar;
    }
    return { w: Math.max(2, Math.round(w)), h: Math.max(2, Math.round(h)) };
  }, [stageSize.width, stageSize.height, project.width, project.height]);

  const clipCount = project.tracks.reduce((n, t) => n + t.clips.length, 0);

  // ---- Image assets dragged from the media library onto the frame ----------
  const onAssetDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(ASSET_IMAGE_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!assetDragOver) setAssetDragOver(true);
  };
  const onAssetDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setAssetDragOver(false);
  };
  const onAssetDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(ASSET_IMAGE_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    setAssetDragOver(false);
    const assetId = e.dataTransfer.getData(ASSET_MIME) || e.dataTransfer.getData(ASSET_IMAGE_MIME);
    if (!assetId) return;
    const state = useEditorStore.getState();
    const asset = state.assets.find((a) => a.id === assetId);
    if (!asset || asset.kind !== 'image') {
      state.showToast('只有图片可以添加到画面', 'info');
      return;
    }
    state.addImageToFrame(asset.id, { atUs: useClock.getState().timeUs });
  };

  return (
    <section className="preview-panel">
      <div
        className={clsx('preview-stage', assetDragOver && 'asset-drop')}
        ref={stageRef}
        onDragOver={onAssetDragOver}
        onDragLeave={onAssetDragLeave}
        onDrop={onAssetDrop}
      >
        <div className="preview-frame" style={{ width: frame.w, height: frame.h }}>
          <canvas ref={canvasRef} className="preview-canvas" />
          {clipCount === 0 && (
            <div className="preview-empty">
              <div className="pe-icon">
                <Clapperboard size={22} />
              </div>
              <div className="pe-title">时间线为空</div>
              <div className="pe-sub">导入素材并添加到时间线后在此预览</div>
            </div>
          )}
          <SelectionOverlay frameW={frame.w} frameH={frame.h} project={project} />
        </div>
        {assetDragOver && (
          <div className="preview-drop-hint">
            <ImagePlus size={18} />
            松开鼠标把图片叠加到画面
          </div>
        )}
      </div>
      <TransportBar />
    </section>
  );
}
