import { US, clamp } from '../core/time';
import { getProjectDuration } from '../core/project';
import {
  createRenderScratch,
  get2d,
  renderComposition,
  type AnyCanvas,
  type C2D,
  type RenderScratch,
  type RenderSource,
} from '../core/render';
import { buildTransitionIndex, getClipGainAt, getEntry } from '../core/scene';
import {
  buildAudioSegments,
  schedulePreviewAudio,
  stopPreviewAudio,
  type PreviewAudioNode,
} from '../core/audio';
import { getSharedAudioContext, runtime } from '../core/runtime';
import {
  registerPauseHook,
  useEditorStore,
  assetRecord,
} from '../store/editor';
import { useClock } from './clock';

const PREVIEW_MAX_W = 1280;
const PREVIEW_MAX_H = 720;
const AUDIO_LEAD_SEC = 0.08;

function computePreviewSize(projectWidth: number, projectHeight: number): { width: number; height: number } {
  const scale = Math.min(PREVIEW_MAX_W / projectWidth, PREVIEW_MAX_H / projectHeight);
  return {
    width: Math.max(2, Math.round(projectWidth * scale)),
    height: Math.max(2, Math.round(projectHeight * scale)),
  };
}

/**
 * The live preview engine.
 * - Frame composition happens off-screen and is blitted atomically to avoid tearing.
 * - AudioContext time is the master clock while playing.
 * - Only the latest requested frame is rendered; obsolete frames are dropped.
 */
export class PreviewEngine {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: C2D | null = null;
  private scratch: RenderScratch | null = null;
  private unsubStore: (() => void) | null = null;
  private unsubClock: (() => void) | null = null;

  private pendingTimeUs: number | null = null;
  private draining = false;
  private generation = 0;

  private playing = false;
  private preparing = false;
  private playToken = 0;
  private rafId: number | null = null;
  private lastFrameIndex = -1;
  private startTimelineUs = 0;
  private startCtxTime = 0;
  private audioNodes: PreviewAudioNode[] = [];
  private usedClipIds = new Set<string>();

  private source: RenderSource = {
    getVideoFrame: (assetId, sourceTimeUs, clipId) => {
      const scratch = this.scratch;
      if (!scratch) return Promise.resolve(null);
      if (clipId) this.usedClipIds.add(clipId);
      return runtime.getVideoFrame(assetId, sourceTimeUs, scratch.width, scratch.height, clipId);
    },
    getImageFrame: (assetId) => {
      const scratch = this.scratch;
      if (!scratch) return Promise.resolve(null);
      return runtime.getImageFrame(assetId, scratch.width, scratch.height);
    },
  };

  attach(canvas: HTMLCanvasElement): void {
    if (this.canvas === canvas) return;
    this.detach();
    this.canvas = canvas;
    this.ctx = get2d(canvas) as C2D;
    this.resizeIfNeeded(true);
    this.unsubStore = useEditorStore.subscribe((state, prev) => {
      if (state.project !== prev.project) this.onProjectChanged();
    });
    this.unsubClock = useClock.subscribe((state, prev) => {
      if (!state.playing && state.timeUs !== prev.timeUs) {
        this.requestRender(state.timeUs);
      }
    });
    this.requestRender(useClock.getState().timeUs);
  }

  detach(): void {
    this.cancelPlayback();
    this.unsubStore?.();
    this.unsubClock?.();
    this.unsubStore = null;
    this.unsubClock = null;
    this.canvas = null;
    this.ctx = null;
    this.scratch = null;
    runtime.releaseVideoReadersExcept(new Set());
    this.usedClipIds.clear();
  }

  private cancelPlayback(): void {
    this.playing = false;
    this.preparing = false;
    this.playToken++;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.stopAudio();
    if (useClock.getState().playing || useClock.getState().buffering) {
      useClock.setState({ playing: false, buffering: false });
    }
  }

  private stopAudio(): void {
    stopPreviewAudio(this.audioNodes);
    this.audioNodes = [];
  }

  private resizeIfNeeded(force = false): boolean {
    const project = useEditorStore.getState().project;
    const { width, height } = computePreviewSize(project.width, project.height);
    const canvas = this.canvas;
    if (!canvas) return false;
    if (!force && this.scratch && this.scratch.width === width && this.scratch.height === height) {
      return false;
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    this.scratch = createRenderScratch(width, height);
    this.lastFrameIndex = -1;
    this.generation++;
    return true;
  }

  private onProjectChanged(): void {
    if (!this.canvas) return;
    this.resizeIfNeeded();
    this.generation++;
    this.lastFrameIndex = -1;
    this.requestRender(useClock.getState().timeUs);
  }

  requestRender(timeUs: number): void {
    if (!this.canvas) return;
    this.pendingTimeUs = Math.max(0, timeUs);
    if (!this.draining) void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pendingTimeUs !== null) {
        const timeUs = this.pendingTimeUs;
        this.pendingTimeUs = null;
        const scratch = this.scratch;
        const ctx = this.ctx;
        if (!scratch || !ctx) continue;
        const generation = this.generation;
        const project = useEditorStore.getState().project;
        try {
          await renderComposition(scratch.frameCtx, project, timeUs, this.source, scratch);
        } catch (error) {
          console.warn('[preview] render failed', error);
          continue;
        } finally {
          runtime.releaseVideoReadersExcept(this.usedClipIds);
          this.usedClipIds.clear();
        }
        if (generation !== this.generation) continue;
        if (!this.ctx || !this.scratch) continue;
        this.ctx.setTransform(1, 0, 0, 1, 0, 0);
        this.ctx.globalAlpha = 1;
        this.ctx.filter = 'none';
        this.ctx.drawImage(this.scratch.frame as AnyCanvas, 0, 0);
      }
    } finally {
      this.draining = false;
    }
  }

  private updateAudioGains(timelineUs: number): void {
    if (this.audioNodes.length === 0) return;
    const audioCtx = getSharedAudioContext();
    const project = useEditorStore.getState().project;
    const index = buildTransitionIndex(project);
    const clips = new Map<string, (typeof project.tracks)[number]['clips'][number]>();
    for (const track of project.tracks) for (const clip of track.clips) clips.set(clip.id, clip);
    const cache = new Map<string, number>();
    for (const node of this.audioNodes) {
      let gain = cache.get(node.clipId);
      if (gain === undefined) {
        const clip = clips.get(node.clipId);
        gain = clip ? getClipGainAt(clip, getEntry(index, clip.id), timelineUs) : 0;
        cache.set(node.clipId, gain);
      }
      try {
        node.gain.gain.setTargetAtTime(gain, audioCtx.currentTime, 0.005);
      } catch {
        node.gain.gain.value = gain;
      }
    }
  }

  async play(): Promise<void> {
    if (this.playing || this.preparing) return;
    if (!this.ctx) return;
    const state = useEditorStore.getState();
    const duration = getProjectDuration(state.project);
    if (duration <= 0) {
      state.showToast('先导入素材并放到时间线上，再开始播放', 'info');
      return;
    }
    let from = Math.round(useClock.getState().timeUs);
    if (from >= duration - 1000) from = 0;

    const token = ++this.playToken;
    this.preparing = true;
    useClock.setState({ buffering: true, timeUs: from });

    try {
      const audioCtx = getSharedAudioContext();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      const fresh = useEditorStore.getState();
      const index = buildTransitionIndex(fresh.project);
      const segments = await buildAudioSegments(
        fresh.project,
        assetRecord(fresh.assets),
        runtime,
        from,
        duration,
        index,
      );
      if (token !== this.playToken) return;
      if (audioCtx.state !== 'running') {
        this.preparing = false;
        useClock.setState({ buffering: false, playing: false });
        fresh.showToast('浏览器暂停了音频上下文，请再次点击播放', 'info');
        return;
      }
      const startAt = audioCtx.currentTime + AUDIO_LEAD_SEC;
      this.audioNodes = schedulePreviewAudio(
        audioCtx,
        audioCtx.destination,
        segments,
        from,
        startAt,
      );
      this.startTimelineUs = from;
      this.startCtxTime = startAt;
      this.lastFrameIndex = -1;
      this.playing = true;
      this.preparing = false;
      useClock.setState({ playing: true, buffering: false, timeUs: from });
      this.updateAudioGains(from);
      this.rafId = requestAnimationFrame(this.tick);
    } catch (error) {
      if (token === this.playToken) {
        this.preparing = false;
        useClock.setState({ buffering: false, playing: false });
        console.warn('[preview] play failed', error);
        useEditorStore.getState().showToast('播放失败，请检查浏览器是否支持 WebCodecs', 'error');
      }
    }
  }

  pause(): void {
    const wasActive = this.playing || this.preparing;
    this.cancelPlayback();
    if (wasActive) {
      const timeUs = useClock.getState().timeUs;
      this.lastFrameIndex = -1;
      this.requestRender(timeUs);
    }
  }

  togglePlay(): void {
    const clock = useClock.getState();
    if (clock.playing || clock.buffering) {
      this.pause();
    } else {
      void this.play();
    }
  }

  private tick = (): void => {
    if (!this.playing) return;
    const audioCtx = getSharedAudioContext();
    const state = useEditorStore.getState();
    const duration = getProjectDuration(state.project);
    const elapsed = audioCtx.currentTime - this.startCtxTime;
    if (elapsed > 0) {
      const targetUs = this.startTimelineUs + elapsed * US;
      if (targetUs >= duration) {
        this.finishAtEnd(duration);
        return;
      }
      useClock.setState({ timeUs: Math.round(targetUs) });
      this.updateAudioGains(targetUs);
      const fps = state.project.fps || 30;
      const frameIndex = Math.floor((targetUs / US) * fps + 1e-6);
      if (frameIndex !== this.lastFrameIndex) {
        this.lastFrameIndex = frameIndex;
        this.requestRender(targetUs);
      }
    } else if (this.lastFrameIndex === -1) {
      // Render the first frame during the short scheduling lead time.
      this.lastFrameIndex = Math.floor((this.startTimelineUs / US) * (state.project.fps || 30));
      this.requestRender(this.startTimelineUs);
    }
    this.rafId = requestAnimationFrame(this.tick);
  };

  private finishAtEnd(duration: number): void {
    this.playing = false;
    this.preparing = false;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.stopAudio();
    useClock.setState({ playing: false, buffering: false, timeUs: Math.round(duration) });
    this.lastFrameIndex = -1;
    this.requestRender(Math.max(0, duration - 1000));
  }

  seekTo(timeUs: number): void {
    const duration = getProjectDuration(useEditorStore.getState().project);
    const target = clamp(Math.round(timeUs), 0, duration);
    const wasPlaying = useClock.getState().playing;
    if (wasPlaying) {
      this.pause();
      useClock.setState({ timeUs: target });
      this.requestRender(target);
      void this.play();
    } else {
      if (useClock.getState().buffering) this.pause();
      useClock.setState({ timeUs: target });
      this.lastFrameIndex = -1;
      this.requestRender(target);
    }
  }

  seekBy(deltaUs: number): void {
    this.seekTo(useClock.getState().timeUs + deltaUs);
  }

  stepFrame(delta: number): void {
    if (useClock.getState().playing || useClock.getState().buffering) this.pause();
    const fps = useEditorStore.getState().project.fps || 30;
    const frame = Math.round((useClock.getState().timeUs * fps) / US) + delta;
    this.seekTo((frame * US) / fps);
  }
}

export const previewEngine = new PreviewEngine();

registerPauseHook(() => previewEngine.pause());
