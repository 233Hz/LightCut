import type { Asset, Clip, Project } from './types';
import { US, clamp } from './time';
import {
  buildTransitionIndex,
  collectAudioClips,
  getActiveWindow,
  getClipGainAt,
  getEntry,
  type ClipTransitionEntry,
  type TransitionIndex,
} from './scene';
import { clipHasAudio } from './project';

export interface AudioRuntimeProvider {
  getAudioBuffer(assetId: string): Promise<AudioBuffer | null>;
  getStretchedBuffer(assetId: string, speed: number): Promise<AudioBuffer | null>;
}

export interface AudioSegment {
  clipId: string;
  assetId: string;
  startUs: number;
  endUs: number;
  /** Buffer-content offset in seconds. */
  offsetSec: number;
  /** Buffer-content duration in seconds (independent of playbackRate). */
  bufferDurSec: number;
  playbackRate: number;
  buffer: AudioBuffer;
}

interface ResolvedClipBuffer {
  buffer: AudioBuffer;
  playbackRate: number;
  sourceToBufferSec: number;
  sourceToBufferFactor: number;
}

async function resolveClipBuffer(
  clip: Clip,
  asset: Asset,
  provider: AudioRuntimeProvider,
): Promise<ResolvedClipBuffer | null> {
  if (!clip.assetId || !clipHasAudio(clip, asset)) return null;
  const preserve = clip.preservePitch && Math.abs(clip.speed - 1) > 0.002;
  try {
    if (preserve) {
      const stretched = await provider.getStretchedBuffer(clip.assetId, clip.speed);
      if (stretched) {
        // Stretched buffer timeline = original / speed, played at rate 1.
        return {
          buffer: stretched,
          playbackRate: 1,
          sourceToBufferSec: 1 / clip.speed,
          sourceToBufferFactor: 1,
        };
      }
    }
    const original = await provider.getAudioBuffer(clip.assetId);
    if (!original) return null;
    return {
      buffer: original,
      playbackRate: clip.speed,
      sourceToBufferSec: 1,
      sourceToBufferFactor: clip.speed,
    };
  } catch {
    return null;
  }
}

/**
 * Builds scheduled audio segments for the window [fromUs, toUs).
 * Clip extensions (transition handles) are included; segments are clamped to decoded buffer bounds.
 */
export async function buildAudioSegments(
  project: Project,
  assets: Record<string, Asset>,
  provider: AudioRuntimeProvider,
  fromUs: number,
  toUs: number,
  index: TransitionIndex = buildTransitionIndex(project),
): Promise<AudioSegment[]> {
  const clips = collectAudioClips(project, assets);
  const segments: AudioSegment[] = [];
  for (const clip of clips) {
    if (!clip.assetId) continue;
    const asset = assets[clip.assetId];
    if (!asset) continue;
    const entry = getEntry(index, clip.id);
    const active = getActiveWindow(clip, entry);
    const windowStart = Math.max(active.startUs, fromUs);
    const windowEnd = Math.min(active.endUs, toUs);
    if (windowEnd - windowStart < 1000) continue;

    const resolved = await resolveClipBuffer(clip, asset, provider);
    if (!resolved) continue;
    const { buffer, playbackRate } = resolved;

    const secAtStart = clip.inUs / US + ((windowStart - clip.startUs) / US) * clip.speed;
    let timelineStart = windowStart;
    let sourceSec = secAtStart;
    if (sourceSec < 0) {
      // Pre-roll reaches before the beginning of the source: delay the start instead of clamping.
      const delayUs = (-sourceSec / clip.speed) * US;
      timelineStart += delayUs;
      sourceSec = 0;
    }
    if (timelineStart >= windowEnd - 1000) continue;

    const bufferOffset = clamp(sourceSec * resolved.sourceToBufferSec, 0, Math.max(0, buffer.duration - 0.0001));
    if (bufferOffset >= buffer.duration - 0.0001) continue;

    const realAvailableSec = (buffer.duration - bufferOffset) / playbackRate;
    const timelineAvailableSec = (windowEnd - timelineStart) / US;
    const playRealSec = Math.min(realAvailableSec, timelineAvailableSec);
    if (playRealSec <= 0.002) continue;
    const contentSec = Math.min(playRealSec * playbackRate, buffer.duration - bufferOffset);
    if (contentSec <= 0.002) continue;

    segments.push({
      clipId: clip.id,
      assetId: clip.assetId,
      startUs: Math.round(timelineStart),
      endUs: Math.round(timelineStart + playRealSec * US),
      offsetSec: bufferOffset,
      bufferDurSec: contentSec,
      playbackRate,
      buffer,
    });
  }
  segments.sort((a, b) => a.startUs - b.startUs);
  return segments;
}

export interface PreviewAudioNode {
  clipId: string;
  gain: GainNode;
  source: AudioBufferSourceNode;
}

/** Schedules segments on a live AudioContext. The caller updates gain values each frame. */
export function schedulePreviewAudio(
  ctx: AudioContext,
  destination: AudioNode,
  segments: AudioSegment[],
  anchorTimelineUs: number,
  anchorCtxTimeSec: number,
): PreviewAudioNode[] {
  const nodes: PreviewAudioNode[] = [];
  for (const seg of segments) {
    const when = anchorCtxTimeSec + (seg.startUs - anchorTimelineUs) / US;
    const source = ctx.createBufferSource();
    source.buffer = seg.buffer;
    source.playbackRate.value = seg.playbackRate;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    gain.connect(destination);
    try {
      source.start(Math.max(0, when), seg.offsetSec, seg.bufferDurSec);
    } catch (err) {
      console.warn('[audio] failed to schedule segment', err);
      try {
        source.disconnect();
        gain.disconnect();
      } catch {
        // ignore
      }
      continue;
    }
    nodes.push({ clipId: seg.clipId, gain, source });
  }
  return nodes;
}

export function stopPreviewAudio(nodes: PreviewAudioNode[]): void {
  for (const node of nodes) {
    try {
      node.source.onended = null;
      node.source.stop();
    } catch {
      // already stopped
    }
    try {
      node.source.disconnect();
      node.gain.disconnect();
    } catch {
      // ignore
    }
  }
  nodes.length = 0;
}

export interface RenderedAudioMix {
  sampleRate: number;
  length: number;
  /** Two channels (left, right), planar Float32. */
  channels: [Float32Array, Float32Array];
}

export interface RenderAudioMixOptions {
  /** Called when the mix enters a new visible stage ("decode" = resolving/stretching clips, "mix" = offline render). */
  onStage?: (stage: 'decode' | 'mix') => void;
}

function buildGainCurve(clip: Clip, entry: ClipTransitionEntry, startUs: number, endUs: number): Float32Array {
  const durSec = Math.max(0.001, (endUs - startUs) / US);
  const points = clamp(Math.ceil(durSec * 200) + 1, 2, 30_000);
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const tUs = startUs + ((endUs - startUs) * i) / (points - 1);
    curve[i] = clamp(getClipGainAt(clip, entry, tUs), 0, 2);
  }
  return curve;
}

/**
 * Offline-renders the complete audio mix with native Web Audio scheduling.
 * Returns null when the timeline has no audible audio content.
 */
export async function renderAudioMix(
  project: Project,
  assets: Record<string, Asset>,
  provider: AudioRuntimeProvider,
  timelineEndUs: number,
  sampleRate = 48000,
  options?: RenderAudioMixOptions,
): Promise<RenderedAudioMix | null> {
  const index = buildTransitionIndex(project);
  options?.onStage?.('decode');
  const segments = await buildAudioSegments(project, assets, provider, 0, timelineEndUs, index);
  if (segments.length === 0) return null;

  options?.onStage?.('mix');
  const length = Math.max(1, Math.ceil((timelineEndUs / US) * sampleRate));
  const offline = new OfflineAudioContext(2, length, sampleRate);
  const clipById = new Map<string, Clip>();
  for (const track of project.tracks) for (const clip of track.clips) clipById.set(clip.id, clip);

  for (const seg of segments) {
    const clip = clipById.get(seg.clipId);
    if (!clip) continue;
    const entry = getEntry(index, seg.clipId);
    const startSec = seg.startUs / US;
    const durSec = (seg.endUs - seg.startUs) / US;
    const source = offline.createBufferSource();
    source.buffer = seg.buffer;
    source.playbackRate.value = seg.playbackRate;
    const gain = offline.createGain();
    source.connect(gain);
    gain.connect(offline.destination);
    try {
      const curve = buildGainCurve(clip, entry, seg.startUs, seg.endUs);
      gain.gain.setValueCurveAtTime(curve, startSec, Math.max(0.001, durSec - 0.0005));
      source.start(startSec, seg.offsetSec, seg.bufferDurSec);
    } catch (err) {
      console.warn('[audio] failed to schedule offline segment', err);
    }
  }

  const rendered = await offline.startRendering();
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  left.set(rendered.getChannelData(0).subarray(0, length));
  if (rendered.numberOfChannels > 1) right.set(rendered.getChannelData(1).subarray(0, length));
  else right.set(left);
  return { sampleRate, length, channels: [left, right] };
}
