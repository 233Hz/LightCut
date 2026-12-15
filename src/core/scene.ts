import {
  isTransitionCrossfade,
  type Asset,
  type Clip,
  type Project,
  type Track,
  type Transition,
  type TransitionType,
} from './types';
import { sampleProp } from './animation';
import { clamp } from './time';
import { clipHasAudio, findClip } from './project';

export interface TransitionLink {
  transition: Transition;
  halfUs: number;
}

export interface ClipTransitionEntry {
  incoming?: TransitionLink;
  outgoing?: TransitionLink;
}

export type TransitionIndex = Map<string, ClipTransitionEntry>;

export function buildTransitionIndex(project: Project): TransitionIndex {
  const index: TransitionIndex = new Map();
  for (const transition of project.transitions) {
    const from = findClip(project, transition.fromClipId);
    const to = findClip(project, transition.toClipId);
    if (!from || !to) continue;
    if (from.track.id !== to.track.id) continue;
    if (from.clip.startUs + from.clip.durationUs !== to.clip.startUs) continue;
    const maxDuration = Math.min(from.clip.durationUs, to.clip.durationUs, transition.durationUs);
    if (maxDuration <= 0) continue;
    const halfUs = Math.floor(maxDuration / 2);
    const link: TransitionLink = { transition, halfUs };
    const fromEntry = index.get(from.clip.id) ?? {};
    if (!fromEntry.outgoing) {
      fromEntry.outgoing = link;
      index.set(from.clip.id, fromEntry);
    }
    const toEntry = index.get(to.clip.id) ?? {};
    if (!toEntry.incoming) {
      toEntry.incoming = link;
      index.set(to.clip.id, toEntry);
    }
  }
  return index;
}

export function getEntry(index: TransitionIndex, clipId: string): ClipTransitionEntry {
  return index.get(clipId) ?? {};
}

export function getActiveWindow(clip: Clip, entry: ClipTransitionEntry): { startUs: number; endUs: number } {
  return {
    startUs: clip.startUs - (entry.incoming?.halfUs ?? 0),
    endUs: clip.startUs + clip.durationUs + (entry.outgoing?.halfUs ?? 0),
  };
}

export function clipFadeFactor(clip: Clip, timelineUs: number): number {
  const end = clip.startUs + clip.durationUs;
  if (timelineUs < clip.startUs || timelineUs >= end) return 1;
  const local = timelineUs - clip.startUs;
  let factor = 1;
  if (clip.fadeInUs > 0 && local < clip.fadeInUs) factor *= local / clip.fadeInUs;
  if (clip.fadeOutUs > 0 && local > clip.durationUs - clip.fadeOutUs) {
    factor *= (clip.durationUs - local) / clip.fadeOutUs;
  }
  return clamp(factor, 0, 1);
}

export function transitionEnvelope(
  type: TransitionType,
  role: 'from' | 'to',
  progress: number,
): number {
  const p = clamp(progress, 0, 1);
  if (isTransitionCrossfade(type)) {
    return role === 'from' ? Math.cos((p * Math.PI) / 2) : Math.sin((p * Math.PI) / 2);
  }
  // Dip to black / white: outgoing fades to zero by the midpoint, incoming rises after it.
  return role === 'from' ? Math.max(0, 1 - p * 2) : Math.max(0, p * 2 - 1);
}

/** Audio gain for a clip at absolute timeline time. Returns 0 when outside its active window. */
export function getClipGainAt(
  clip: Clip,
  entry: ClipTransitionEntry,
  timelineUs: number,
): number {
  const { startUs } = getActiveWindow(clip, entry);
  const endUs = startUs + clip.durationUs + (entry.incoming?.halfUs ?? 0) + (entry.outgoing?.halfUs ?? 0);
  if (timelineUs < startUs || timelineUs >= endUs) return 0;
  const nominalEnd = clip.startUs + clip.durationUs;
  const local = clamp(timelineUs - clip.startUs, 0, clip.durationUs);
  let gain = Math.max(0, sampleProp(clip, 'volume', local));
  if (timelineUs >= clip.startUs && timelineUs < nominalEnd) gain *= clipFadeFactor(clip, timelineUs);

  if (entry.incoming) {
    const half = entry.incoming.halfUs;
    const cut = clip.startUs;
    if (timelineUs >= cut - half && timelineUs < cut + half) {
      const p = (timelineUs - (cut - half)) / (2 * half);
      gain *= transitionEnvelope(entry.incoming.transition.type, 'to', p);
    }
  }
  if (entry.outgoing) {
    const half = entry.outgoing.halfUs;
    const cut = nominalEnd;
    if (timelineUs >= cut - half && timelineUs < cut + half) {
      const p = (timelineUs - (cut - half)) / (2 * half);
      gain *= transitionEnvelope(entry.outgoing.transition.type, 'from', p);
    }
  }
  return clamp(gain, 0, 2);
}

/** Maps timeline time to a source timestamp in microseconds, including transition handle areas. */
export function clipSourceTimeUs(clip: Clip, timelineUs: number): number {
  return clip.inUs + (timelineUs - clip.startUs) * clip.speed;
}

export type VisualTrackState =
  | { kind: 'single'; clip: Clip; entry: ClipTransitionEntry }
  | {
      kind: 'transition';
      from: Clip;
      to: Clip;
      fromEntry: ClipTransitionEntry;
      toEntry: ClipTransitionEntry;
      transition: Transition;
      progress: number;
    };

export function getTrackVisualState(
  project: Project,
  track: Track,
  timelineUs: number,
  index: TransitionIndex,
): VisualTrackState | null {
  if (track.kind === 'audio' || track.hidden) return null;
  const active: Clip[] = [];
  for (const clip of track.clips) {
    const entry = getEntry(index, clip.id);
    const { startUs, endUs } = getActiveWindow(clip, entry);
    if (timelineUs >= startUs && timelineUs < endUs) active.push(clip);
  }
  if (active.length === 0) return null;

  if (active.length >= 2) {
    for (const a of active) {
      const aEntry = getEntry(index, a.id);
      const outgoing = aEntry.outgoing;
      if (!outgoing) continue;
      const cut = a.startUs + a.durationUs;
      const b = active.find((c) => c.id === outgoing.transition.toClipId);
      if (!b) continue;
      const half = outgoing.halfUs;
      if (timelineUs < cut - half || timelineUs >= cut + half) continue;
      const progress = (timelineUs - (cut - half)) / (2 * half);
      return {
        kind: 'transition',
        from: a,
        to: b,
        fromEntry: aEntry,
        toEntry: getEntry(index, b.id),
        transition: outgoing.transition,
        progress: clamp(progress, 0, 1),
      };
    }
  }

  // Single clip. Ignore a clip that is only visible because of an inconsistent extension.
  const clip = active[0];
  const isNominal = timelineUs >= clip.startUs && timelineUs < clip.startUs + clip.durationUs;
  if (!isNominal) return null;
  return { kind: 'single', clip, entry: getEntry(index, clip.id) };
}

export interface AudioSourceSpec {
  clip: Clip;
  gain: number;
  activeStartUs: number;
  activeEndUs: number;
}

/** All clips that can contribute audio, regardless of whether they are audible at `timelineUs`. */
export function collectAudioClips(project: Project, assets: Record<string, Asset>): Clip[] {
  const result: Clip[] = [];
  for (const track of project.tracks) {
    if (track.muted) continue;
    for (const clip of track.clips) {
      if (clipHasAudio(clip, clip.assetId ? assets[clip.assetId] : undefined)) result.push(clip);
    }
  }
  return result;
}

export function visualTrackOrder(project: Project): Track[] {
  // Rendering order is bottom -> top, i.e. reverse of the displayed track list.
  return [...project.tracks].reverse().filter((t) => t.kind !== 'audio');
}
