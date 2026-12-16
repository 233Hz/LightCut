import {
  DEFAULT_PROPS,
  DEFAULT_TEXT_STYLE,
  type AnimatableProp,
  type Asset,
  type Clip,
  type Easing,
  type FontFamilyKey,
  type KeyframeTracks,
  type Project,
  type PropValues,
  type TextStyle,
  type Track,
  type TrackKind,
  type Transition,
  type TransitionType,
} from './types';
import { MIN_CLIP_US, clamp, roundUs, secToUs } from './time';
import {
  rescaleKeyframes,
  sampleKeyframes,
  sampleProp,
  sortKeys,
  splitKeyframes,
  uid,
  upsertKeyframe,
} from './animation';

export const IMAGE_DEFAULT_US = secToUs(4);
export const TEXT_DEFAULT_US = secToUs(3);
export const MIN_TRANSITION_US = 100_000;
export const MAX_TRANSITION_US = secToUs(3);
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 4;

function cloneProject(project: Project): Project {
  return structuredClone(project);
}

function touch(project: Project): Project {
  project.updatedAt = Date.now();
  return project;
}

export function createProject(name = '未命名项目'): Project {
  const now = Date.now();
  const videoTrack: Track = {
    id: uid('trk'),
    kind: 'video',
    name: '主视频',
    muted: false,
    hidden: false,
    clips: [],
  };
  const audioTrack: Track = {
    id: uid('trk'),
    kind: 'audio',
    name: '音频',
    muted: false,
    hidden: false,
    clips: [],
  };
  return {
    id: uid('prj'),
    name,
    width: 1920,
    height: 1080,
    fps: 30,
    tracks: [videoTrack, audioTrack],
    transitions: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function findTrack(project: Project, trackId: string): Track | undefined {
  return project.tracks.find((t) => t.id === trackId);
}

export function findClip(
  project: Project,
  clipId: string,
): { track: Track; clip: Clip; index: number } | null {
  for (const track of project.tracks) {
    const index = track.clips.findIndex((c) => c.id === clipId);
    if (index >= 0) return { track, clip: track.clips[index], index };
  }
  return null;
}

export function getProjectDuration(project: Project): number {
  let end = 0;
  for (const track of project.tracks) {
    for (const clip of track.clips) end = Math.max(end, clip.startUs + clip.durationUs);
  }
  return end;
}

export function getTrackEnd(track: Track): number {
  let end = 0;
  for (const clip of track.clips) end = Math.max(end, clip.startUs + clip.durationUs);
  return end;
}

export function isVisualKind(kind: Clip['kind']): boolean {
  return kind === 'video' || kind === 'image' || kind === 'text';
}

export function isFiniteSource(clip: Clip): boolean {
  return clip.kind === 'video' || clip.kind === 'audio';
}

export function clipHasAudio(clip: Clip, asset?: Asset): boolean {
  if (clip.kind === 'audio') return true;
  if (clip.kind === 'video') return Boolean(asset?.hasAudioTrack);
  return false;
}

/** First non-overlapping position at or after `preferredUs`. */
export function findPlacementStart(
  track: Track,
  preferredUs: number,
  durationUs: number,
  ignoreClipId?: string,
): number {
  const clips = track.clips
    .filter((c) => c.id !== ignoreClipId)
    .slice()
    .sort((a, b) => a.startUs - b.startUs);
  let start = Math.max(0, roundUs(preferredUs));
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 1000) {
    changed = false;
    for (const c of clips) {
      const end = start + durationUs;
      const cEnd = c.startUs + c.durationUs;
      if (start < cEnd && end > c.startUs) {
        start = cEnd;
        changed = true;
      }
    }
  }
  return start;
}

function getOrCreateTrack(project: Project, kind: TrackKind): Track {
  if (kind === 'video') {
    const existing = project.tracks.find((t) => t.kind === 'video');
    if (existing) return existing;
  }
  if (kind === 'audio') {
    const existing = project.tracks.find((t) => t.kind === 'audio');
    if (existing) return existing;
  }
  return addTrackToDraft(project, kind);
}

function addTrackToDraft(project: Project, kind: TrackKind): Track {
  const count = project.tracks.filter((t) => t.kind === kind).length + 1;
  const labels: Record<TrackKind, string> = {
    video: '主视频',
    overlay: '叠加',
    text: '文字',
    audio: '音频',
  };
  const track: Track = {
    id: uid('trk'),
    kind,
    name: `${labels[kind]} ${count}`,
    muted: false,
    hidden: false,
    clips: [],
  };
  if (kind === 'overlay') {
    const videoIdx = project.tracks.findIndex((t) => t.kind === 'video');
    project.tracks.splice(videoIdx >= 0 ? videoIdx : Math.max(0, project.tracks.length - 1), 0, track);
  } else if (kind === 'text') {
    project.tracks.unshift(track);
  } else {
    project.tracks.push(track);
  }
  return track;
}

export function addTrack(project: Project, kind: TrackKind): { project: Project; track: Track } {
  const next = cloneProject(project);
  const track = addTrackToDraft(next, kind);
  return { project: touch(next), track };
}

function baseClip(asset: Asset, trackId: string, kind: Clip['kind'], durationUs: number): Clip {
  return {
    id: uid('clip'),
    kind,
    name: asset.name,
    trackId,
    assetId: asset.id,
    startUs: 0,
    durationUs,
    inUs: 0,
    speed: 1,
    preservePitch: true,
    props: { ...DEFAULT_PROPS },
    keyframes: {},
    fadeInUs: 0,
    fadeOutUs: 0,
  };
}

export function addAssetClip(
  project: Project,
  asset: Asset,
  options: { atUs?: number; trackId?: string; preferOverlay?: boolean } = {},
): { project: Project; clip: Clip; track: Track } | null {
  const isAudio = asset.kind === 'audio';
  let durationUs: number;
  if (asset.kind === 'image') durationUs = IMAGE_DEFAULT_US;
  else durationUs = asset.durationUs;
  if (!Number.isFinite(durationUs) || durationUs <= 0) return null;

  const next = cloneProject(project);
  let track: Track | undefined;
  if (options.trackId) {
    const candidate = findTrack(next, options.trackId);
    if (candidate) {
      if (isAudio && candidate.kind !== 'audio') return null;
      if (!isAudio && !(candidate.kind === 'video' || candidate.kind === 'overlay')) return null;
      track = candidate;
    }
  }
  if (!track) {
    if (isAudio) track = getOrCreateTrack(next, 'audio');
    else if (options.preferOverlay) track = getOrCreateTrack(next, 'overlay');
    else track = getOrCreateTrack(next, 'video');
  }

  const kind: Clip['kind'] = asset.kind === 'image' ? 'image' : isAudio ? 'audio' : 'video';
  const clip = baseClip(asset, track.id, kind, durationUs);
  const preferred = options.atUs ?? getTrackEnd(track);
  clip.startUs = findPlacementStart(track, preferred, durationUs);
  track.clips.push(clip);
  track.clips.sort((a, b) => a.startUs - b.startUs);
  return { project: touch(next), clip, track };
}

export function createTextClip(
  project: Project,
  options: { text?: string; atUs?: number; durationUs?: number } = {},
): { project: Project; clip: Clip; track: Track } {
  const next = cloneProject(project);
  const track = getOrCreateTrack(next, 'text');
  const durationUs = Math.max(MIN_CLIP_US, roundUs(options.durationUs ?? TEXT_DEFAULT_US));
  const clip: Clip = {
    id: uid('clip'),
    kind: 'text',
    name: '文字',
    trackId: track.id,
    startUs: 0,
    durationUs,
    inUs: 0,
    speed: 1,
    preservePitch: true,
    props: { ...DEFAULT_PROPS },
    keyframes: {},
    fadeInUs: 0,
    fadeOutUs: 0,
    text: options.text ?? '双击编辑文字',
    textStyle: { ...DEFAULT_TEXT_STYLE },
  };
  clip.startUs = findPlacementStart(track, options.atUs ?? getTrackEnd(track), durationUs);
  track.clips.push(clip);
  track.clips.sort((a, b) => a.startUs - b.startUs);
  return { project: touch(next), clip, track };
}

/** Clamp new clip start inside the free gap between its neighbours. */
export function moveClip(project: Project, clipId: string, desiredStartUs: number): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { track, clip } = found;
  const others = track.clips.filter((c) => c.id !== clipId).sort((a, b) => a.startUs - b.startUs);
  let prevEnd = 0;
  let nextStart = Number.POSITIVE_INFINITY;
  for (const other of others) {
    const otherEnd = other.startUs + other.durationUs;
    if (otherEnd <= clip.startUs + 1) prevEnd = Math.max(prevEnd, otherEnd);
    else if (other.startUs >= clip.startUs + clip.durationUs - 1) nextStart = Math.min(nextStart, other.startUs);
  }
  const maxStart = Math.max(prevEnd, nextStart - clip.durationUs);
  const newStart = Math.round(clamp(desiredStartUs, prevEnd, maxStart));
  if (newStart === clip.startUs) return project;
  clip.startUs = newStart;
  track.clips.sort((a, b) => a.startUs - b.startUs);
  return touch(next);
}

/** Absolute placement used by drag & drop and non-gesture edits. */
export function placeClip(project: Project, clipId: string, desiredStartUs: number): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { track, clip } = found;
  const placed = findPlacementStart(track, Math.max(0, desiredStartUs), clip.durationUs, clipId);
  if (placed === clip.startUs) return project;
  clip.startUs = placed;
  track.clips.sort((a, b) => a.startUs - b.startUs);
  return touch(next);
}

/** Swap two adjacent clips within their combined span, preserving any gap between them. */
function swapAdjacentClips(left: Clip, right: Clip): void {
  const end = right.startUs + right.durationUs;
  right.startUs = left.startUs;
  left.startUs = end - left.durationUs;
}

/**
 * Reorder a clip within its track to `targetIndex` (0-based, sorted by start time).
 * The moved clip swaps past its crossed neighbours one at a time, so each pair
 * keeps its combined time span and no overlaps or gaps are invented. Transitions
 * whose clips are no longer adjacent are dropped.
 */
export function reorderClip(project: Project, clipId: string, targetIndex: number): Project {
  if (!Number.isFinite(targetIndex)) return project;
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { track } = found;
  track.clips.sort((a, b) => a.startUs - b.startUs);
  const from = track.clips.findIndex((c) => c.id === clipId);
  const to = Math.round(clamp(targetIndex, 0, track.clips.length - 1));
  if (from < 0 || from === to) return project;
  let index = from;
  while (index < to) {
    swapAdjacentClips(track.clips[index], track.clips[index + 1]);
    [track.clips[index], track.clips[index + 1]] = [track.clips[index + 1], track.clips[index]];
    index++;
  }
  while (index > to) {
    swapAdjacentClips(track.clips[index - 1], track.clips[index]);
    [track.clips[index - 1], track.clips[index]] = [track.clips[index], track.clips[index - 1]];
    index--;
  }
  track.clips.sort((a, b) => a.startUs - b.startUs);
  next.transitions = validateTransitions(next);
  return touch(next);
}

/**
 * Slot index (0-based, sorted by start time) for a clip dragged horizontally to
 * `ghostStartUs`, evaluated against the track layout captured when the drag began.
 * A neighbour is crossed once the dragged ghost overlaps it by more than half of
 * the shorter clip's duration, so clips of very different lengths swap after a
 * proportional drag instead of having to cross each other's centres.
 */
export function reorderTargetIndex(
  clips: ReadonlyArray<Pick<Clip, 'id' | 'startUs' | 'durationUs'>>,
  clipId: string,
  ghostStartUs: number,
): number {
  const from = clips.findIndex((c) => c.id === clipId);
  if (from < 0) return -1;
  const dragged = clips[from];
  const ghostEndUs = ghostStartUs + dragged.durationUs;
  let target = 0;
  for (let i = 0; i < clips.length; i++) {
    if (i === from) continue;
    const other = clips[i];
    const half = Math.min(dragged.durationUs, other.durationUs) / 2;
    if (i < from) {
      // A clip originally in front stays in front until the ghost slides into it.
      if (other.startUs + other.durationUs - ghostStartUs <= half) target++;
    } else if (ghostEndUs - other.startUs > half) {
      // A clip originally behind moves in front once the ghost reaches into it.
      target++;
    }
  }
  return target;
}

export function trimClip(
  project: Project,
  clipId: string,
  edge: 'start' | 'end',
  newEdgeUs: number,
  getAssetDurationUs: (assetId?: string) => number | undefined,
): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { track, clip } = found;
  const others = track.clips.filter((c) => c.id !== clipId).sort((a, b) => a.startUs - b.startUs);
  const clipEnd = clip.startUs + clip.durationUs;
  const prev = others.filter((c) => c.startUs + c.durationUs <= clip.startUs + 1).pop();
  const nextClip = others.find((c) => c.startUs >= clipEnd - 1);
  const prevEnd = prev ? prev.startUs + prev.durationUs : 0;
  const nextStart = nextClip ? nextClip.startUs : Number.POSITIVE_INFINITY;
  const assetDuration = getAssetDurationUs(clip.assetId);
  const finite = isFiniteSource(clip) && assetDuration !== undefined;

  if (edge === 'start') {
    const minDuration = Math.min(MIN_CLIP_US, clip.durationUs);
    const sourceMin = finite ? clip.startUs - clip.inUs / clip.speed : Number.NEGATIVE_INFINITY;
    const lower = Math.max(prevEnd, sourceMin);
    const upper = clipEnd - minDuration;
    const start = Math.round(clamp(newEdgeUs, lower, Math.max(lower, upper)));
    const delta = start - clip.startUs;
    clip.startUs = start;
    clip.durationUs = clipEnd - start;
    clip.inUs = Math.max(0, clip.inUs + delta * clip.speed);
  } else {
    const minEnd = clip.startUs + Math.min(MIN_CLIP_US, clip.durationUs);
    const sourceMax = finite
      ? clip.startUs + Math.max(0, (assetDuration! - clip.inUs) / clip.speed)
      : Number.POSITIVE_INFINITY;
    const upper = Math.max(minEnd, Math.min(nextStart, sourceMax));
    const end = Math.round(clamp(newEdgeUs, minEnd, upper));
    clip.durationUs = end - clip.startUs;
  }
  clip.fadeInUs = clamp(clip.fadeInUs, 0, clip.durationUs);
  clip.fadeOutUs = clamp(clip.fadeOutUs, 0, clip.durationUs);
  track.clips.sort((a, b) => a.startUs - b.startUs);
  next.transitions = validateTransitions(next);
  return touch(next);
}

export function applyPropValue(
  project: Project,
  clipId: string,
  prop: AnimatableProp,
  value: number,
  playheadUs: number,
): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { clip } = found;
  if (clip.keyframes[prop] && clip.keyframes[prop]!.length > 0) {
    upsertKeyframe(clip, prop, playheadUs - clip.startUs, value);
  } else {
    clip.props[prop] = value;
  }
  return touch(next);
}

export function applyPropValues(
  project: Project,
  clipId: string,
  patch: Partial<PropValues>,
  playheadUs: number,
): Project {
  let next = project;
  for (const [prop, value] of Object.entries(patch) as [AnimatableProp, number][]) {
    next = applyPropValue(next, clipId, prop, value, playheadUs);
  }
  return next;
}

export function toggleKeyframe(
  project: Project,
  clipId: string,
  prop: AnimatableProp,
  playheadUs: number,
): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { clip } = found;
  const local = Math.round(clamp(playheadUs - clip.startUs, 0, clip.durationUs));
  const keys = clip.keyframes[prop] ? [...clip.keyframes[prop]!] : [];
  const existing = keys.find((k) => Math.abs(k.timeUs - local) <= 500);
  if (existing) {
    const remaining = keys.filter((k) => k.id !== existing.id);
    if (remaining.length === 0) {
      const sampled = sampleKeyframes(keys, local);
      if (Number.isFinite(sampled)) clip.props[prop] = sampled;
      delete clip.keyframes[prop];
    } else {
      clip.keyframes[prop] = sortKeys(remaining);
    }
  } else {
    const value = sampleProp(clip, prop, local);
    keys.push({ id: uid('kf'), timeUs: local, value, easing: 'linear' });
    clip.keyframes[prop] = sortKeys(keys);
  }
  return touch(next);
}

export function removeKeyframe(
  project: Project,
  clipId: string,
  prop: AnimatableProp,
  keyId: string,
): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { clip } = found;
  const keys = clip.keyframes[prop];
  if (!keys) return project;
  const target = keys.find((k) => k.id === keyId);
  if (!target) return project;
  const remaining = keys.filter((k) => k.id !== keyId);
  if (remaining.length === 0) {
    const value = sampleKeyframes(keys, target.timeUs);
    if (Number.isFinite(value)) clip.props[prop] = value;
    delete clip.keyframes[prop];
  } else {
    clip.keyframes[prop] = sortKeys(remaining);
  }
  return touch(next);
}

export function setKeyframeEasing(
  project: Project,
  clipId: string,
  prop: AnimatableProp,
  keyId: string,
  easing: Easing,
): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  const key = found?.clip.keyframes[prop]?.find((k) => k.id === keyId);
  if (!key) return project;
  key.easing = easing;
  return touch(next);
}

export function moveKeyframe(
  project: Project,
  clipId: string,
  prop: AnimatableProp,
  keyId: string,
  timeUs: number,
): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  const keys = found?.clip.keyframes[prop];
  if (!keys) return project;
  const key = keys.find((k) => k.id === keyId);
  if (!key) return project;
  const time = Math.round(clamp(timeUs, 0, found!.clip.durationUs));
  if (time === key.timeUs) return project;
  key.timeUs = time;
  found!.clip.keyframes[prop] = sortKeys(keys);
  return touch(next);
}

export function resetProp(project: Project, clipId: string, prop: AnimatableProp): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  delete found.clip.keyframes[prop];
  found.clip.props[prop] = DEFAULT_PROPS[prop];
  return touch(next);
}

export function clearKeyframes(project: Project, clipId: string, prop: AnimatableProp): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  delete found.clip.keyframes[prop];
  return touch(next);
}

export function setClipSpeed(project: Project, clipId: string, rawSpeed: number): Project {
  const speed = Math.round(clamp(rawSpeed, MIN_SPEED, MAX_SPEED) * 100) / 100;
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { track, clip } = found;
  if (Math.abs(speed - clip.speed) < 0.001) return project;
  const oldDuration = clip.durationUs;
  const oldEnd = clip.startUs + oldDuration;
  const sourceSpan = oldDuration * clip.speed;
  const newDuration = Math.max(MIN_CLIP_US, Math.round(sourceSpan / speed));
  const delta = newDuration - oldDuration;
  for (const other of track.clips) {
    if (other.id !== clipId && other.startUs >= oldEnd - 1) other.startUs = Math.max(0, other.startUs + delta);
  }
  rescaleKeyframes(clip, oldDuration, newDuration);
  clip.speed = speed;
  clip.durationUs = newDuration;
  clip.fadeInUs = clamp(clip.fadeInUs, 0, newDuration);
  clip.fadeOutUs = clamp(clip.fadeOutUs, 0, newDuration);
  track.clips.sort((a, b) => a.startUs - b.startUs);
  next.transitions = validateTransitions(next);
  return touch(next);
}

export function setClipPreservePitch(project: Project, clipId: string, preserve: boolean): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found || found.clip.preservePitch === preserve) return project;
  found.clip.preservePitch = preserve;
  return touch(next);
}

export function setFade(project: Project, clipId: string, edge: 'in' | 'out', valueUs: number): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const v = Math.round(clamp(valueUs, 0, found.clip.durationUs));
  if (edge === 'in') found.clip.fadeInUs = v;
  else found.clip.fadeOutUs = v;
  return touch(next);
}

export function setClipText(project: Project, clipId: string, text: string): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found || found.clip.kind !== 'text') return project;
  found.clip.text = text;
  found.clip.name = text.trim().slice(0, 16) || '文字';
  return touch(next);
}

export function setClipTextStyle(project: Project, clipId: string, patch: Partial<TextStyle>): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found || found.clip.kind !== 'text') return project;
  found.clip.textStyle = { ...DEFAULT_TEXT_STYLE, ...found.clip.textStyle, ...patch };
  return touch(next);
}

export function splitClipAt(
  project: Project,
  clipId: string,
  playheadUs: number,
): { project: Project; secondClipId?: string } {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return { project };
  const { track, clip, index } = found;
  const local = playheadUs - clip.startUs;
  const minSide = Math.min(MIN_CLIP_US, clip.durationUs / 2);
  if (local < minSide || clip.durationUs - local < minSide) return { project };

  const firstDur = Math.round(local);
  const secondDur = clip.durationUs - firstDur;
  const second: Clip = {
    ...structuredClone(clip),
    id: uid('clip'),
    startUs: clip.startUs + firstDur,
    durationUs: secondDur,
    inUs: clip.inUs + firstDur * clip.speed,
    keyframes: splitKeyframes(clip, firstDur),
  };
  const firstKeys: KeyframeTracks = {};
  for (const prop of Object.keys(clip.keyframes) as AnimatableProp[]) {
    const keys = clip.keyframes[prop];
    if (!keys) continue;
    const kept = keys.filter((k) => k.timeUs < firstDur);
    if (kept.length > 0) firstKeys[prop] = kept;
  }
  clip.durationUs = firstDur;
  clip.keyframes = firstKeys;
  clip.fadeInUs = clamp(clip.fadeInUs, 0, firstDur);
  clip.fadeOutUs = clamp(clip.fadeOutUs, 0, firstDur);
  second.fadeInUs = clamp(second.fadeInUs, 0, secondDur);
  second.fadeOutUs = clamp(second.fadeOutUs, 0, secondDur);

  track.clips.splice(index + 1, 0, second);
  track.clips.sort((a, b) => a.startUs - b.startUs);

  for (const tr of next.transitions) {
    if (tr.fromClipId === clip.id) {
      tr.fromClipId = second.id;
    }
    void tr;
  }
  next.transitions = validateTransitions(next);
  return { project: touch(next), secondClipId: second.id };
}

export function deleteClip(project: Project, clipId: string, ripple = false): Project {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return project;
  const { track, clip } = found;
  track.clips = track.clips.filter((c) => c.id !== clipId);
  if (ripple) {
    const removedEnd = clip.startUs + clip.durationUs;
    for (const other of track.clips) {
      if (other.startUs >= removedEnd - 1) other.startUs = Math.max(0, other.startUs - clip.durationUs);
    }
  }
  next.transitions = validateTransitions(next);
  return touch(next);
}

export function duplicateClip(project: Project, clipId: string): { project: Project; clipId?: string } {
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return { project };
  const { track, clip } = found;
  const copy: Clip = structuredClone(clip);
  copy.id = uid('clip');
  for (const prop of Object.keys(copy.keyframes) as AnimatableProp[]) {
    copy.keyframes[prop] = copy.keyframes[prop]!.map((k) => ({ ...k, id: uid('kf') }));
  }
  copy.startUs = findPlacementStart(track, clip.startUs + clip.durationUs, clip.durationUs);
  track.clips.push(copy);
  track.clips.sort((a, b) => a.startUs - b.startUs);
  return { project: touch(next), clipId: copy.id };
}

export function validateTransitions(project: Project): Transition[] {
  const valid: Transition[] = [];
  const seenCuts = new Set<string>();
  for (const tr of project.transitions) {
    const fromFound = findClip(project, tr.fromClipId);
    const toFound = findClip(project, tr.toClipId);
    if (!fromFound || !toFound) continue;
    if (fromFound.track.id !== toFound.track.id) continue;
    if (fromFound.clip.startUs + fromFound.clip.durationUs !== toFound.clip.startUs) continue;
    const maxDuration = Math.floor(Math.min(fromFound.clip.durationUs, toFound.clip.durationUs));
    if (maxDuration < MIN_TRANSITION_US) continue;
    const cutKey = `${tr.fromClipId}>${tr.toClipId}`;
    if (seenCuts.has(cutKey)) continue;
    seenCuts.add(cutKey);
    valid.push({
      ...tr,
      durationUs: Math.round(clamp(tr.durationUs, MIN_TRANSITION_US, maxDuration)),
    });
  }
  return valid;
}

export function addTransition(
  project: Project,
  fromClipId: string,
  toClipId: string,
  type: TransitionType = 'dissolve',
  durationUs = secToUs(0.5),
): { project: Project; transition?: Transition } {
  const next = cloneProject(project);
  const fromFound = findClip(next, fromClipId);
  const toFound = findClip(next, toClipId);
  if (!fromFound || !toFound) return { project };
  if (fromFound.track.id !== toFound.track.id) return { project };
  if (fromFound.clip.startUs + fromFound.clip.durationUs !== toFound.clip.startUs) return { project };
  const maxDuration = Math.min(fromFound.clip.durationUs, toFound.clip.durationUs);
  if (maxDuration < MIN_TRANSITION_US) return { project };
  const existing = next.transitions.find((t) => t.fromClipId === fromClipId && t.toClipId === toClipId);
  let transition: Transition;
  if (existing) {
    existing.type = type;
    existing.durationUs = Math.round(clamp(durationUs, MIN_TRANSITION_US, maxDuration));
    transition = existing;
  } else {
    transition = {
      id: uid('tr'),
      fromClipId,
      toClipId,
      type,
      durationUs: Math.round(clamp(durationUs, MIN_TRANSITION_US, maxDuration)),
    };
    next.transitions.push(transition);
  }
  next.transitions = validateTransitions(next);
  transition = next.transitions.find((t) => t.id === transition.id) ?? transition;
  return { project: touch(next), transition };
}

export function updateTransition(
  project: Project,
  transitionId: string,
  patch: Partial<Pick<Transition, 'type' | 'durationUs'>>,
): Project {
  const next = cloneProject(project);
  const tr = next.transitions.find((t) => t.id === transitionId);
  if (!tr) return project;
  if (patch.type) tr.type = patch.type;
  if (patch.durationUs !== undefined) {
    const fromFound = findClip(next, tr.fromClipId);
    const toFound = findClip(next, tr.toClipId);
    if (!fromFound || !toFound) return project;
    const maxDuration = Math.min(fromFound.clip.durationUs, toFound.clip.durationUs);
    tr.durationUs = Math.round(clamp(patch.durationUs, MIN_TRANSITION_US, Math.min(MAX_TRANSITION_US, maxDuration)));
  }
  return touch(next);
}

export function removeTransition(project: Project, transitionId: string): Project {
  if (!project.transitions.some((t) => t.id === transitionId)) return project;
  const next = cloneProject(project);
  next.transitions = next.transitions.filter((t) => t.id !== transitionId);
  return touch(next);
}

export function setTrackFlag(project: Project, trackId: string, flag: 'muted' | 'hidden', value: boolean): Project {
  const next = cloneProject(project);
  const track = findTrack(next, trackId);
  if (!track) return project;
  track[flag] = value;
  return touch(next);
}

export function setProjectAspect(project: Project, width: number, height: number): Project {
  if (width === project.width && height === project.height) return project;
  const next = cloneProject(project);
  const rx = width / project.width;
  const ry = height / project.height;
  for (const track of next.tracks) {
    for (const clip of track.clips) {
      clip.props.x *= rx;
      clip.props.y *= ry;
      for (const prop of ['x', 'y'] as AnimatableProp[]) {
        const keys = clip.keyframes[prop];
        if (!keys) continue;
        keys.forEach((k) => {
          k.value *= prop === 'x' ? rx : ry;
        });
      }
    }
  }
  next.width = width;
  next.height = height;
  return touch(next);
}

export function renameProject(project: Project, name: string): Project {
  const trimmed = name.trim() || '未命名项目';
  if (trimmed === project.name) return project;
  const next = cloneProject(project);
  next.name = trimmed;
  return touch(next);
}

export function setClipFontScale(project: Project) {
  return project;
}

/**
 * Isolates one clip into a single-track project starting at time 0 for "export selected clip".
 * The clip keeps its transforms, keyframes, fades, speed, in-point and audio; other clips,
 * tracks and transitions are dropped. Returns null when the clip no longer exists.
 */
export function extractClipProject(project: Project, clipId: string): Project | null {
  if (!findClip(project, clipId)) return null;
  const next = cloneProject(project);
  const found = findClip(next, clipId);
  if (!found) return null;
  const { track, clip } = found;
  clip.startUs = 0;
  track.clips = [clip];
  track.muted = false;
  track.hidden = false;
  next.tracks = [track];
  next.transitions = [];
  return touch(next);
}

export type { FontFamilyKey };
