import { describe, expect, it } from 'vitest';
import {
  IMAGE_DEFAULT_US,
  MAX_SPEED,
  MIN_SPEED,
  MIN_TRANSITION_US,
  TEXT_DEFAULT_US,
  addAssetClip,
  addTrack,
  addTransition,
  applyPropValue,
  applyPropValues,
  clearKeyframes,
  createProject,
  createTextClip,
  deleteClip,
  duplicateClip,
  extractClipProject,
  findClip,
  findPlacementStart,
  getProjectDuration,
  moveClip,
  moveKeyframe,
  placeClip,
  removeKeyframe,
  removeTransition,
  renameProject,
  reorderClip,
  reorderTargetIndex,
  resetProp,
  setClipPreservePitch,
  setClipSpeed,
  setClipText,
  setClipTextStyle,
  setFade,
  setKeyframeEasing,
  setProjectAspect,
  setTrackFlag,
  splitClipAt,
  toggleKeyframe,
  trimClip,
  updateTransition,
  validateTransitions,
} from '../src/core/project';
import { sampleProp } from '../src/core/animation';
import { DEFAULT_PROPS, type Keyframe, type Project } from '../src/core/types';
import { US } from '../src/core/time';
import {
  makeAudioAsset,
  makeClip,
  makeImageAsset,
  makeVideoAsset,
  secs,
  withClips,
} from './helpers';

function kf(timeSec: number, value: number, easing: Keyframe['easing'] = 'linear', id = `k_${timeSec}`): Keyframe {
  return { id, timeUs: Math.round(timeSec * US), value, easing };
}

function clipIds(project: Project): string[][] {
  return project.tracks.map((t) => t.clips.map((c) => c.id));
}

const dur = (assetId: string | undefined) => (assetId === 'asset-video' ? 10 * US : undefined);

describe('createProject', () => {
  it('starts with a 1080p 30fps project and video + audio tracks', () => {
    const p = createProject();
    expect(p.name).toBe('未命名项目');
    expect([p.width, p.height, p.fps]).toEqual([1920, 1080, 30]);
    expect(p.tracks.map((t) => t.kind)).toEqual(['video', 'audio']);
    expect(p.tracks.every((t) => t.clips.length === 0)).toBe(true);
    expect(p.transitions).toEqual([]);
    expect(getProjectDuration(p)).toBe(0);
  });
});

describe('addAssetClip / addTextClip / findPlacementStart', () => {
  it('places the first clip at the requested time and does not mutate the original', () => {
    const p = createProject();
    const result = addAssetClip(p, makeVideoAsset(), { atUs: 2 * US })!;
    expect(result).not.toBeNull();
    expect(p.tracks[0].clips).toHaveLength(0);
    const clips = result.project.tracks[0].clips;
    expect(clips).toHaveLength(1);
    expect(secs(clips[0].startUs)).toBe(2);
    expect(secs(clips[0].durationUs)).toBe(10);
    expect(clips[0].kind).toBe('video');
    expect(clips[0].trackId).toBe(result.project.tracks[0].id);
  });

  it('uses kind defaults: image 4s, text 3s, audio goes to the audio track', () => {
    const p = createProject();
    const image = addAssetClip(p, makeImageAsset())!;
    expect(image.clip.kind).toBe('image');
    expect(image.clip.durationUs).toBe(IMAGE_DEFAULT_US);
    expect(image.track.kind).toBe('video');

    const audio = addAssetClip(image.project, makeAudioAsset())!;
    expect(audio.clip.kind).toBe('audio');
    expect(audio.track.kind).toBe('audio');
    expect(secs(audio.clip.durationUs)).toBe(10);

    const text = createTextClip(audio.project, { atUs: 1 * US });
    expect(text.track.kind).toBe('text');
    expect(text.clip.kind).toBe('text');
    expect(text.clip.durationUs).toBe(TEXT_DEFAULT_US);
    expect(text.clip.text).toBe('双击编辑文字');
    expect(secs(text.clip.startUs)).toBe(1);
    // Text tracks sit above the main video track in display order.
    expect(text.project.tracks[0].kind).toBe('text');
  });

  it('rejects assets with no usable duration', () => {
    const p = createProject();
    expect(addAssetClip(p, makeVideoAsset({ durationUs: 0 }))).toBeNull();
    expect(addAssetClip(p, makeVideoAsset({ durationUs: Number.NaN }))).toBeNull();
  });

  it('validates explicit track kinds', () => {
    const p = createProject();
    const audioTrack = p.tracks.find((t) => t.kind === 'audio')!;
    expect(addAssetClip(p, makeAudioAsset(), { trackId: audioTrack.id })).not.toBeNull();
    const videoTrack = p.tracks.find((t) => t.kind === 'video')!;
    expect(addAssetClip(p, makeAudioAsset(), { trackId: videoTrack.id })).toBeNull();
    expect(addAssetClip(p, makeVideoAsset(), { trackId: audioTrack.id })).toBeNull();
  });

  it('appends without overlap and skips occupied regions', () => {
    const p = createProject();
    const first = addAssetClip(p, makeVideoAsset({ id: 'v1', durationUs: 4 * US }), { atUs: 0 })!;
    // Preferred position overlaps; pushed to the end of the first clip.
    const second = addAssetClip(first.project, makeVideoAsset({ id: 'v2', durationUs: 3 * US }), { atUs: 1 * US })!;
    expect(secs(second.clip.startUs)).toBe(4);
    // A free gap is usable.
    const third = addAssetClip(second.project, makeVideoAsset({ id: 'v3', durationUs: 2 * US }), { atUs: 7 * US })!;
    expect(secs(third.clip.startUs)).toBe(7);
    const fourth = addAssetClip(third.project, makeVideoAsset({ id: 'v4', durationUs: 2 * US }), { atUs: 6 * US })!;
    expect(secs(fourth.clip.startUs)).toBe(9);
    expect(clipIds(fourth.project)[0]).toHaveLength(4);
  });

  it('findPlacementStart walks past every overlapping clip', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 5, 5)]);
    const track = p.tracks[0];
    // Start at 1s overlaps a (0..4) -> 4s; a 2s clip at 4..6 would then overlap b (5..10) -> 10s.
    expect(secs(findPlacementStart(track, 1 * US, 2 * US))).toBe(10);
    // A 1s clip fits in the free gap 4..5 only if it stays inside it; starting at 4 it collides with nothing.
    expect(secs(findPlacementStart(track, 1 * US, 1 * US))).toBe(4);
    // 4 + 3 overlaps b (5..10) -> moves to 10.
    expect(secs(findPlacementStart(track, 4 * US, 3 * US))).toBe(10);
    expect(secs(findPlacementStart(track, 4 * US, 1 * US))).toBe(4);
    expect(secs(findPlacementStart(track, 12 * US, 1 * US))).toBe(12);
    // Negative preferred times clamp to zero (then still skip occupied space).
    expect(findPlacementStart(createProject().tracks[0], -5 * US, 1 * US)).toBe(0);
    expect(secs(findPlacementStart(track, -5 * US, 1 * US))).toBe(4);
    // Ignoring the clip itself lets it keep its slot.
    expect(secs(findPlacementStart(track, 5 * US, 5 * US, 'b'))).toBe(5);
  });
});

describe('moveClip / placeClip', () => {
  it('clamps dragging between the neighbouring clips', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 6, 2), makeClip('c', 12, 4)]);
    const trackId = p.tracks[0].id;
    expect(secs(moveClip(p, 'b', 0).tracks[0].clips[1].startUs)).toBe(4);
    expect(secs(moveClip(p, 'b', 100 * US).tracks[0].clips[1].startUs)).toBe(10);
    expect(secs(moveClip(p, 'b', 7 * US).tracks[0].clips[1].startUs)).toBe(7);
    // First clip cannot move before zero or into its right neighbour.
    expect(secs(moveClip(p, 'a', -3 * US).tracks[0].clips[0].startUs)).toBe(0);
    expect(secs(moveClip(p, 'a', 9 * US).tracks[0].clips[0].startUs)).toBe(2);
    // Last clip can move right freely.
    expect(secs(moveClip(p, 'c', 30 * US).tracks[0].clips[2].startUs)).toBe(30);
    // Original project untouched; unknown ids are a no-op.
    expect(secs(p.tracks[0].clips[1].startUs)).toBe(6);
    expect(moveClip(p, 'missing', US)).toBe(p);
    expect(moveClip(p, 'b', 6 * US)).toBe(p);
    void trackId;
  });

  it('placeClip drops a clip at the next free slot at or after the requested time', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 6, 2)]);
    expect(secs(placeClip(p, 'b', 2 * US).tracks[0].clips[1].startUs)).toBe(4);
    expect(secs(placeClip(p, 'b', 10 * US).tracks[0].clips[1].startUs)).toBe(10);
    expect(placeClip(p, 'b', 6 * US)).toBe(p);
    expect(placeClip(p, 'nope', 0)).toBe(p);
  });
});

describe('reorderClip', () => {
  it('swaps crossed clips while keeping their combined span and durations', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 4, 2), makeClip('c', 6, 4)]);
    const moved = reorderClip(p, 'b', 0);
    expect(moved.tracks[0].clips.map((c) => [c.id, secs(c.startUs), secs(c.durationUs)])).toEqual([
      ['b', 0, 2],
      ['a', 2, 4],
      ['c', 6, 4],
    ]);
    // Original project untouched and no-op targets return the same object.
    expect(p.tracks[0].clips.map((c) => c.id)).toEqual(['a', 'b', 'c']);
    expect(reorderClip(p, 'b', 1)).toBe(p);
    expect(reorderClip(p, 'b', 2)).not.toBe(p);
    expect(reorderClip(p, 'missing', 0)).toBe(p);
    expect(reorderClip(p, 'b', Number.NaN)).toBe(p);
  });

  it('preserves gaps and total timeline length when reordering across gaps', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 6, 2), makeClip('c', 12, 4)]);
    const front = reorderClip(p, 'c', 0);
    expect(front.tracks[0].clips.map((c) => [c.id, secs(c.startUs), secs(c.durationUs)])).toEqual([
      ['c', 0, 4],
      ['a', 6, 4],
      ['b', 14, 2],
    ]);
    expect(getProjectDuration(front)).toBe(getProjectDuration(p));
    // Swapping back restores the original layout exactly.
    const back = reorderClip(front, 'c', 2);
    expect(back.tracks[0].clips.map((c) => [c.id, secs(c.startUs)])).toEqual([
      ['a', 0],
      ['b', 6],
      ['c', 12],
    ]);
  });

  it('drops transitions whose clips are no longer adjacent', () => {
    const p = addTransition(
      addTransition(withClips([makeClip('a', 0, 4), makeClip('b', 4, 4), makeClip('c', 8, 4)]), 'a', 'b').project,
      'b',
      'c',
    ).project;
    expect(p.transitions).toHaveLength(2);
    const moved = reorderClip(p, 'a', 2);
    expect(moved.tracks[0].clips.map((c) => c.id)).toEqual(['b', 'c', 'a']);
    expect(moved.transitions).toHaveLength(1);
    expect(moved.transitions[0].fromClipId).toBe('b');
    expect(moved.transitions[0].toClipId).toBe('c');
  });
});

describe('reorderTargetIndex', () => {
  const spans = [
    { id: 'a', startUs: 0, durationUs: 4 * US },
    { id: 'b', startUs: 4 * US, durationUs: 4 * US },
    { id: 'c', startUs: 8 * US, durationUs: 4 * US },
  ];

  it('crosses a neighbour once the ghost overlaps it by half the clip length', () => {
    expect(reorderTargetIndex(spans, 'a', 2 * US - 1)).toBe(0);
    expect(reorderTargetIndex(spans, 'a', 2 * US + 1)).toBe(1);
    expect(reorderTargetIndex(spans, 'a', 6 * US + 1)).toBe(2);
    // Dragging left uses the same threshold mirrored.
    expect(reorderTargetIndex(spans, 'c', 6 * US - 1)).toBe(1);
    expect(reorderTargetIndex(spans, 'c', 2 * US - 1)).toBe(0);
    expect(reorderTargetIndex(spans, 'missing', 0)).toBe(-1);
  });

  it('accounts for gaps between clips', () => {
    const gapped = [
      { id: 'a', startUs: 0, durationUs: 4 * US },
      { id: 'b', startUs: 6 * US, durationUs: 2 * US },
    ];
    // Threshold: gap (2s) + half of the shorter clip (1s).
    expect(reorderTargetIndex(gapped, 'a', 3 * US - 1)).toBe(0);
    expect(reorderTargetIndex(gapped, 'a', 3 * US + 1)).toBe(1);
    expect(reorderTargetIndex(gapped, 'b', 3 * US + 1)).toBe(1);
    expect(reorderTargetIndex(gapped, 'b', 3 * US - 1)).toBe(0);
  });

  it('lets clips of very different lengths cross with a small overlap', () => {
    const mixed = [
      { id: 'long', startUs: 0, durationUs: 60 * US },
      { id: 'short', startUs: 60 * US, durationUs: 1 * US },
    ];
    // The 1s clip moves in front of the 60s clip after just 0.5s of overlap.
    expect(reorderTargetIndex(mixed, 'short', 59.6 * US)).toBe(1);
    expect(reorderTargetIndex(mixed, 'short', 59.4 * US)).toBe(0);
    // And the 60s clip moves behind the 1s clip after dragging it 0.5s right.
    expect(reorderTargetIndex(mixed, 'long', 0.4 * US)).toBe(0);
    expect(reorderTargetIndex(mixed, 'long', 0.6 * US)).toBe(1);
  });
});

describe('trimClip', () => {
  it('keeps clips inside their neighbours and shifts the source in-point for start trims', () => {
    const p = withClips([
      makeClip('a', 0, 1),
      makeClip('b', 3, 4, { inUs: 1 * US }),
      makeClip('c', 8, 2),
    ]);
    // Extend start of b earlier: limited by source in-point (start 3 - 1s = 2s), not by a (ends at 1s).
    let next = trimClip(p, 'b', 'start', 0, dur);
    let b = findClip(next, 'b')!.clip;
    expect(secs(b.startUs)).toBe(2);
    expect(secs(b.inUs)).toBe(0);
    expect(secs(b.durationUs)).toBe(5);
    // Trim b's start later: keeps the cut at 7s, consumes 1s of source.
    next = trimClip(p, 'b', 'start', 4 * US, dur);
    b = findClip(next, 'b')!.clip;
    expect([secs(b.startUs), secs(b.durationUs), secs(b.inUs)]).toEqual([4, 3, 2]);
    // Cannot trim past the minimum clip duration.
    next = trimClip(p, 'b', 'start', 100 * US, dur);
    b = findClip(next, 'b')!.clip;
    expect(secs(b.durationUs)).toBe(0.1);
    expect(secs(b.startUs)).toBeCloseTo(6.9, 6);
    expect(secs(b.inUs)).toBeCloseTo(4.9, 6);
    // Trimming the start earlier than the previous clip still stops at the neighbour.
    const blocked = withClips([makeClip('p', 0, 2.5), makeClip('q', 3, 2, { inUs: 2 * US })]);
    expect(secs(findClip(trimClip(blocked, 'q', 'start', 0, dur), 'q')!.clip.startUs)).toBe(2.5);
  });

  it('clamps end trims to neighbour start, source end and minimum duration', () => {
    const p = withClips([makeClip('a', 0, 4, { inUs: 0 }), makeClip('b', 6, 2)]);
    // Extend a into the gap: allowed, stopped by b at 6.
    let a = findClip(trimClip(p, 'a', 'end', 10 * US, dur), 'a')!.clip;
    expect(secs(a.durationUs)).toBe(6);
    // Shrink below minimum: clamped to 0.1s.
    a = findClip(trimClip(p, 'a', 'end', 0, dur), 'a')!.clip;
    expect(secs(a.durationUs)).toBe(0.1);
    // Source-bounded: speed 2 uses source twice as fast, asset is 10s long.
    const fast = withClips([makeClip('f', 0, 4, { speed: 2 })]);
    const f = findClip(trimClip(fast, 'f', 'end', 100 * US, dur), 'f')!.clip;
    expect(secs(f.durationUs)).toBe(5);
  });

  it('treats text and image clips as unbounded sources', () => {
    const p = withClips([makeClip('t', 0, 3, { kind: 'text', assetId: undefined })]);
    const t = findClip(trimClip(p, 't', 'end', 20 * US, dur), 't')!.clip;
    expect(secs(t.durationUs)).toBe(20);
    const img = withClips([makeClip('i', 0, 4, { kind: 'image', assetId: undefined })]);
    const i = findClip(trimClip(img, 'i', 'end', 12 * US, dur), 'i')!.clip;
    expect(secs(i.durationUs)).toBe(12);
  });

  it('clamps fades and drops transitions broken by the trim', () => {
    const p = withClips([makeClip('a', 0, 4, { assetId: 'a1', fadeInUs: 1.5 * US }), makeClip('b', 4, 4)]);
    const added = addTransition(p, 'a', 'b', 'dissolve', 0.5 * US).project;
    expect(added.transitions).toHaveLength(1);
    // Shorten a so the cut is no longer shared: the transition becomes invalid.
    const next = trimClip(added, 'a', 'end', 3 * US, dur);
    const a = findClip(next, 'a')!.clip;
    expect(next.transitions).toHaveLength(0);
    expect(a.fadeInUs).toBeLessThanOrEqual(a.durationUs);
    // Unknown clip is a no-op.
    expect(trimClip(p, 'zz', 'end', 0, dur)).toBe(p);
  });
});

describe('splitClipAt', () => {
  it('splits into adjacent halves and remaps outgoing transitions to the second half', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 4, 4)]);
    const withTr = addTransition(p, 'a', 'b', 'wipeLeft', 0.5 * US).project;
    const { project: next, secondClipId } = splitClipAt(withTr, 'a', 1.5 * US);
    expect(secondClipId).toBeTruthy();
    const clips = next.tracks[0].clips;
    expect(clips.map((c) => [c.id, secs(c.startUs), secs(c.durationUs)])).toEqual([
      ['a', 0, 1.5],
      [secondClipId, 1.5, 2.5],
      ['b', 4, 4],
    ]);
    expect(next.transitions).toHaveLength(1);
    expect(next.transitions[0].fromClipId).toBe(secondClipId);
    expect(next.transitions[0].toClipId).toBe('b');
    // Original project is unchanged.
    expect(withTr.tracks[0].clips[0].durationUs).toBe(4 * US);
    expect(withTr.transitions[0].fromClipId).toBe('a');
  });

  it('advances the source in-point for the second half using the clip speed', () => {
    const p = withClips([makeClip('a', 2, 4, { inUs: 1 * US, speed: 2 })]);
    const { project: next, secondClipId } = splitClipAt(p, 'a', 4 * US);
    const second = findClip(next, secondClipId!)!.clip;
    expect(secs(second.startUs)).toBe(4);
    expect(secs(second.durationUs)).toBe(2);
    // Local cut = 2s of output at 2x consumes 4s of source.
    expect(secs(second.inUs)).toBe(5);
    expect(second.speed).toBe(2);
  });

  it('distributes keyframes with curve continuity across the cut', () => {
    const p = withClips([
      makeClip('a', 0, 4, {
        keyframes: {
          x: [kf(0, 0, 'linear'), kf(2, 100, 'linear'), kf(3.5, 200)],
          opacity: [kf(0.25, 0.5)],
        },
        fadeInUs: 1 * US,
        fadeOutUs: 1 * US,
      }),
    ]);
    const { project: next, secondClipId } = splitClipAt(p, 'a', 1 * US);
    const first = findClip(next, 'a')!.clip;
    const second = findClip(next, secondClipId!)!.clip;
    expect(first.keyframes.x!.map((k) => [k.timeUs, k.value])).toEqual([[0, 0]]);
    // Keys completely before the cut stay on the first half.
    expect(first.keyframes.opacity!.map((k) => [secs(k.timeUs), k.value])).toEqual([[0.25, 0.5]]);
    expect(second.keyframes.opacity).toBeUndefined();
    expect(second.keyframes.x!.map((k) => [secs(k.timeUs), k.value])).toEqual([
      [0, 50],
      [1, 100],
      [2.5, 200],
    ]);
    // The sampled value at the start of the second half equals the curve at the cut.
    expect(sampleProp(second, 'x', 0)).toBe(50);
    // Fades are clamped to the new durations.
    for (const clip of [first, second]) {
      expect(clip.fadeInUs).toBeLessThanOrEqual(clip.durationUs);
      expect(clip.fadeOutUs).toBeLessThanOrEqual(clip.durationUs);
    }
  });

  it('refuses to split outside the clip or right next to its edges', () => {
    const p = withClips([makeClip('a', 2, 4)]);
    expect(splitClipAt(p, 'a', 1 * US).secondClipId).toBeUndefined();
    expect(splitClipAt(p, 'a', 2 * US).secondClipId).toBeUndefined();
    expect(splitClipAt(p, 'a', 2.05 * US).secondClipId).toBeUndefined();
    expect(splitClipAt(p, 'a', 5.95 * US).secondClipId).toBeUndefined();
    expect(splitClipAt(p, 'a', 6 * US).secondClipId).toBeUndefined();
    expect(splitClipAt(p, 'a', 4 * US).secondClipId).toBeTruthy();
    // Exact mid-point on a minimum-length clip is allowed.
    const tiny = withClips([makeClip('t', 0, 0.1)]);
    expect(splitClipAt(tiny, 't', 0.05 * US).secondClipId).toBeTruthy();
    expect(splitClipAt(p, 'missing', 4 * US).project).toBe(p);
  });
});

describe('deleteClip / duplicateClip', () => {
  it('deletes with and without ripple and drops affected transitions', () => {
    const base = withClips([makeClip('a', 0, 4), makeClip('b', 4, 6), makeClip('c', 10, 4)]);
    const p = addTransition(addTransition(base, 'a', 'b').project, 'b', 'c').project;
    expect(p.transitions).toHaveLength(2);

    const plain = deleteClip(p, 'b', false);
    expect(plain.tracks[0].clips.map((c) => [c.id, secs(c.startUs)])).toEqual([
      ['a', 0],
      ['c', 10],
    ]);
    expect(plain.transitions).toHaveLength(0);

    const rippled = deleteClip(p, 'b', true);
    expect(rippled.tracks[0].clips.map((c) => [c.id, secs(c.startUs), secs(c.durationUs)])).toEqual([
      ['a', 0, 4],
      ['c', 4, 4],
    ]);
    expect(rippled.transitions).toHaveLength(0);

    // Ripple deleting the first clip moves everything to zero.
    const first = deleteClip(p, 'a', true);
    expect(first.tracks[0].clips.map((c) => [c.id, secs(c.startUs)])).toEqual([
      ['b', 0],
      ['c', 6],
    ]);
    expect(first.transitions).toHaveLength(1);
    expect(first.transitions[0].fromClipId).toBe('b');
    expect(deleteClip(p, 'missing')).toBe(p);
  });

  it('duplicates a clip right after itself or at the next free slot, deep-copying keyframes', () => {
    const p = withClips([
      makeClip('a', 0, 4, { keyframes: { scale: [kf(0, 1), kf(2, 2)] }, fadeInUs: 0.5 * US, text: undefined }),
    ]);
    const { project: next, clipId } = duplicateClip(p, 'a');
    expect(clipId).toBeTruthy();
    expect(clipId).not.toBe('a');
    const clips = next.tracks[0].clips;
    expect(clips.map((c) => [secs(c.startUs), secs(c.durationUs)])).toEqual([
      [0, 4],
      [4, 4],
    ]);
    const copy = clips[1];
    expect(copy.keyframes.scale!.map((k) => k.value)).toEqual([1, 2]);
    expect(copy.keyframes.scale![0].id).not.toBe('a');
    const keyIdsBefore = p.tracks[0].clips[0].keyframes.scale!.map((k) => k.id);
    expect(copy.keyframes.scale!.every((key) => !keyIdsBefore.includes(key.id))).toBe(true);

    // With a following clip the copy is pushed past it.
    const occupied = withClips([makeClip('a', 0, 4), makeClip('b', 6, 2)]);
    const pushed = duplicateClip(occupied, 'a');
    const placed = findClip(pushed.project, pushed.clipId!)!.clip;
    expect(secs(placed.startUs)).toBe(8);
    expect(duplicateClip(occupied, 'missing').clipId).toBeUndefined();
  });
});

describe('property values and keyframes', () => {
  it('sets static props when no keyframes exist and upserts keys when they do', () => {
    const p = withClips([makeClip('a', 2, 4)]);
    const staticSet = applyPropValue(p, 'a', 'scale', 1.5, 3 * US);
    const clip = findClip(staticSet, 'a')!.clip;
    expect(clip.props.scale).toBe(1.5);
    expect(clip.keyframes.scale).toBeUndefined();

    const keyed = {
      ...staticSet,
      tracks: staticSet.tracks.map((t, i) =>
        i === 0
          ? { ...t, clips: t.clips.map((c) => ({ ...c, keyframes: { scale: [kf(0, 1), kf(4, 3)] } })) }
          : t,
      ),
    };
    // Playhead 4s -> local 2s, exactly in the middle of the curve = 2.
    const updated = applyPropValue(keyed, 'a', 'scale', 2.5, 4 * US);
    const keyedClip = findClip(updated, 'a')!.clip;
    expect(keyedClip.props.scale).toBe(1.5);
    expect(keyedClip.keyframes.scale!.map((k) => [secs(k.timeUs), k.value])).toEqual([
      [0, 1],
      [2, 2.5],
      [4, 3],
    ]);
    // Outside the clip the key time is clamped to the clip bounds.
    const clamped = applyPropValue(keyed, 'a', 'scale', 9, 100 * US);
    expect(findClip(clamped, 'a')!.clip.keyframes.scale!.at(-1)!.timeUs).toBe(4 * US);
  });

  it('applyPropValues applies a batch of property values', () => {
    const p = withClips([makeClip('a', 0, 4)]);
    const next = applyPropValues(p, 'a', { brightness: 1.2, contrast: 0.8, x: 25 }, 0);
    const clip = findClip(next, 'a')!.clip;
    expect(clip.props.brightness).toBe(1.2);
    expect(clip.props.contrast).toBe(0.8);
    expect(clip.props.x).toBe(25);
  });

  it('toggleKeyframe adds a key at the playhead sampled from the current value', () => {
    const p = withClips([
      makeClip('a', 2, 4, {
        props: { ...DEFAULT_PROPS, scale: 1.4 },
        keyframes: { x: [kf(0, 0), kf(2, 100)] },
      }),
    ]);
    // Playhead 3s -> local 1s.
    const added = toggleKeyframe(p, 'a', 'scale', 3 * US);
    const clip = findClip(added, 'a')!.clip;
    expect(clip.keyframes.scale!.map((k) => [secs(k.timeUs), k.value, k.easing])).toEqual([[1, 1.4, 'linear']]);
    // Adding another scale key samples the existing curve (single key -> constant 1.4 then changed).
    const added2 = toggleKeyframe(added, 'a', 'scale', 5 * US);
    const clip2 = findClip(added2, 'a')!.clip;
    expect(clip2.keyframes.scale!.map((k) => [secs(k.timeUs), k.value])).toEqual([
      [1, 1.4],
      [3, 1.4],
    ]);
    // Playhead before the clip clamps to local time zero.
    const atStart = toggleKeyframe(p, 'a', 'rotation', 0);
    expect(findClip(atStart, 'a')!.clip.keyframes.rotation![0].timeUs).toBe(0);
  });

  it('toggling an existing key removes it; removing the last key restores the sampled static value', () => {
    const p = withClips([
      makeClip('a', 0, 4, {
        props: { ...DEFAULT_PROPS, scale: 3 },
        keyframes: { scale: [kf(1, 2, 'linear', 'first'), kf(2, 4, 'linear', 'second')] },
      }),
    ]);
    // Remove "first": the curve keeps the other key.
    const once = toggleKeyframe(p, 'a', 'scale', 1 * US);
    const clip1 = findClip(once, 'a')!.clip;
    expect(clip1.keyframes.scale!.map((k) => k.id)).toEqual(['second']);
    expect(clip1.props.scale).toBe(3);

    // Remove the last remaining key at 2s: the sampled value (4) becomes the static prop.
    const twice = toggleKeyframe(once, 'a', 'scale', 2 * US);
    const clip2 = findClip(twice, 'a')!.clip;
    expect(clip2.keyframes.scale).toBeUndefined();
    expect(clip2.props.scale).toBe(4);
  });

  it('removeKeyframe, setKeyframeEasing, moveKeyframe and resetProp behave on keyed clips', () => {
    const p = withClips([
      makeClip('a', 0, 4, {
        props: { ...DEFAULT_PROPS, opacity: 0.9, x: 10 },
        keyframes: {
          opacity: [kf(0, 0.2, 'linear', 'k0'), kf(1, 0.6, 'linear', 'k1'), kf(2, 1, 'linear', 'k2')],
          x: [kf(1, 100, 'linear', 'kx')],
        },
      }),
    ]);
    const removed = removeKeyframe(p, 'a', 'opacity', 'k1');
    expect(findClip(removed, 'a')!.clip.keyframes.opacity!.map((k) => k.id)).toEqual(['k0', 'k2']);
    const last = removeKeyframe(removeKeyframe(removed, 'a', 'opacity', 'k0'), 'a', 'opacity', 'k2');
    const clip = findClip(last, 'a')!.clip;
    expect(clip.keyframes.opacity).toBeUndefined();
    expect(clip.props.opacity).toBe(1);
    expect(removeKeyframe(p, 'a', 'opacity', 'missing')).toBe(p);

    const eased = setKeyframeEasing(p, 'a', 'opacity', 'k0', 'easeIn');
    expect(findClip(eased, 'a')!.clip.keyframes.opacity!.map((k) => k.easing)).toEqual(['easeIn', 'linear', 'linear']);
    expect(setKeyframeEasing(p, 'a', 'opacity', 'missing', 'hold')).toBe(p);

    const moved = moveKeyframe(p, 'a', 'opacity', 'k0', 3 * US);
    expect(findClip(moved, 'a')!.clip.keyframes.opacity!.map((k) => k.id)).toEqual(['k1', 'k2', 'k0']);
    const clamped = moveKeyframe(p, 'a', 'opacity', 'k0', -5 * US);
    expect(findClip(clamped, 'a')!.clip.keyframes.opacity![0].timeUs).toBe(0);
    const clampedEnd = moveKeyframe(p, 'a', 'x', 'kx', 99 * US);
    expect(findClip(clampedEnd, 'a')!.clip.keyframes.x![0].timeUs).toBe(4 * US);

    const reset = resetProp(p, 'a', 'opacity');
    const resetClip = findClip(reset, 'a')!.clip;
    expect(resetClip.keyframes.opacity).toBeUndefined();
    expect(resetClip.props.opacity).toBe(DEFAULT_PROPS.opacity);
    expect(resetClip.keyframes.x).toHaveLength(1);
    expect(findClip(reset, 'a')!.clip.props.x).toBe(10);

    const cleared = clearKeyframes(p, 'a', 'x');
    expect(findClip(cleared, 'a')!.clip.keyframes.x).toBeUndefined();
    expect(findClip(cleared, 'a')!.clip.props.x).toBe(10);
  });
});

describe('setClipSpeed', () => {
  it('keeps the source span, updates duration and ripples later clips', () => {
    const p = withClips([
      makeClip('a', 0, 4, { keyframes: { scale: [kf(0, 1), kf(2, 1.5), kf(4, 2)] }, fadeOutUs: 3.5 * US }),
      makeClip('b', 4, 2),
      makeClip('c', 6, 2),
    ]);
    const withTr = addTransition(addTransition(p, 'a', 'b').project, 'b', 'c').project;
    const faster = setClipSpeed(withTr, 'a', 2);
    const a = findClip(faster, 'a')!.clip;
    expect(a.speed).toBe(2);
    expect(secs(a.durationUs)).toBe(2);
    expect(secs(a.durationUs * a.speed)).toBe(4);
    // Following clips move left by the removed 2s; both transitions stay valid.
    expect(faster.tracks[0].clips.map((c) => secs(c.startUs))).toEqual([0, 2, 4]);
    expect(faster.transitions).toHaveLength(2);
    expect(secs(faster.transitions[0].durationUs)).toBe(0.5);
    // Keyframes rescale proportionally and fades clamp to the new duration.
    expect(a.keyframes.scale!.map((k) => [secs(k.timeUs), k.value])).toEqual([
      [0, 1],
      [1, 1.5],
      [2, 2],
    ]);
    expect(a.fadeOutUs).toBeLessThanOrEqual(a.durationUs);

    // Slowing down ripples the following clips to the right.
    const slower = setClipSpeed(faster, 'a', 0.5);
    expect(slower.tracks[0].clips.map((c) => secs(c.startUs))).toEqual([0, 8, 10]);
    expect(secs(findClip(slower, 'a')!.clip.durationUs)).toBe(8);
    expect(secs(findClip(slower, 'a')!.clip.durationUs * 0.5)).toBe(4);
    expect(slower.transitions).toHaveLength(2);
  });

  it('clamps the speed to 0.25x..4x with two decimals and ignores no-op edits', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 4, 2)]);
    expect(setClipSpeed(p, 'a', 10).tracks[0].clips[0].speed).toBe(MAX_SPEED);
    expect(setClipSpeed(p, 'a', 0.01).tracks[0].clips[0].speed).toBe(MIN_SPEED);
    expect(setClipSpeed(p, 'a', 1.336).tracks[0].clips[0].speed).toBe(1.34);
    expect(setClipSpeed(p, 'a', 1.334).tracks[0].clips[0].speed).toBe(1.33);
    expect(setClipSpeed(p, 'a', 1.001).tracks[0].clips[0].speed).toBe(1);
    expect(setClipSpeed(p, 'a', 1)).toBe(p);
    expect(setClipSpeed(p, 'missing', 2)).toBe(p);
  });

  it('resolves ripple overflow toward zero and re-clamps transitions', () => {
    // A is 4s at 4x -> changing to 2x doubles its duration... use a shrinking tail:
    const grow = withClips([makeClip('a', 0, 4, { speed: 4 }), makeClip('b', 4, 2)]);
    const grown = setClipSpeed(grow, 'a', 1);
    expect(secs(findClip(grown, 'a')!.clip.durationUs)).toBe(16);
    expect(secs(findClip(grown, 'b')!.clip.startUs)).toBe(16);

    // Shrinking the second clip below the transition duration clamps the transition.
    const tail = withClips([makeClip('a', 0, 6), makeClip('b', 6, 2)]);
    const withTr = addTransition(tail, 'a', 'b', 'dissolve', 1 * US).project;
    const shrunk = setClipSpeed(withTr, 'b', 4);
    expect(secs(findClip(shrunk, 'b')!.clip.durationUs)).toBe(0.5);
    expect(shrunk.transitions).toHaveLength(1);
    expect(secs(shrunk.transitions[0].durationUs)).toBe(0.5);
    const shrunkMore = setClipSpeed(setClipSpeed(withTr, 'b', 4), 'b', 4);
    expect(shrunkMore).toBeDefined();
    // Speed change never drops below the minimum clip length (0.1s).
    const tiny = withClips([makeClip('t', 0, 0.15, { speed: 1 })]);
    const sped = setClipSpeed(tiny, 't', 4);
    expect(findClip(sped, 't')!.clip.durationUs).toBe(100_000);
    // Transitions with a < 0.1s neighbour cannot exist, so the old one is dropped.
    const tinyTail = withClips([makeClip('a', 0, 2), makeClip('b', 2, 0.15)]);
    expect(addTransition(tinyTail, 'a', 'b', 'dissolve', 0.1 * US).project.transitions).toHaveLength(1);
    const tooShort = setClipSpeed(addTransition(tinyTail, 'a', 'b', 'dissolve', 0.1 * US).project, 'b', 4);
    expect(findClip(tooShort, 'b')!.clip.durationUs).toBe(100_000);
    expect(tooShort.transitions).toHaveLength(1);
  });

  it('preservePitch toggles without creating a new project for no-ops', () => {
    const p = withClips([makeClip('a', 0, 4)]);
    const off = setClipPreservePitch(p, 'a', false);
    expect(findClip(off, 'a')!.clip.preservePitch).toBe(false);
    expect(setClipPreservePitch(off, 'a', false)).toBe(off);
    expect(setClipPreservePitch(p, 'missing', false)).toBe(p);
  });
});

describe('fades and text clips', () => {
  it('setFade clamps between zero and the clip duration', () => {
    const p = withClips([makeClip('a', 0, 4)]);
    expect(findClip(setFade(p, 'a', 'in', 1.5 * US), 'a')!.clip.fadeInUs).toBe(1_500_000);
    expect(findClip(setFade(p, 'a', 'out', 99 * US), 'a')!.clip.fadeOutUs).toBe(4_000_000);
    expect(findClip(setFade(p, 'a', 'in', -3), 'a')!.clip.fadeInUs).toBe(0);
    expect(setFade(p, 'missing', 'in', 0)).toBe(p);
  });

  it('setClipText updates the name and setClipTextStyle merges defaults', () => {
    const p = createProject();
    const { project, clip } = createTextClip(p, { atUs: 0 });
    const named = setClipText(project, clip.id, '  你好，LightCut 本地视频剪辑工具  ');
    const textClip = findClip(named, clip.id)!.clip;
    expect(textClip.text).toBe('  你好，LightCut 本地视频剪辑工具  ');
    expect(textClip.name).toBe('你好，LightCut 本地视频');
    expect(findClip(setClipText(named, clip.id, '   '), clip.id)!.clip.name).toBe('文字');
    expect(setClipText(project, 'missing', 'x')).toBe(project);

    const styled = setClipTextStyle(project, clip.id, { fontSize: 120, color: '#ff0000' });
    const style = findClip(styled, clip.id)!.clip.textStyle!;
    expect(style.fontSize).toBe(120);
    expect(style.color).toBe('#ff0000');
    expect(style.fontWeight).toBe(700);
    expect(style.align).toBe('center');
    // Text styling only applies to text clips.
    const video = withClips([makeClip('v', 0, 2)]);
    expect(setClipTextStyle(video, 'v', { fontSize: 10 })).toBe(video);
  });
});

describe('transitions', () => {
  it('adds transitions only between adjacent clips on the same track', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 4, 4), makeClip('c', 10, 4)]);
    expect(addTransition(p, 'a', 'c', 'dissolve').transition).toBeUndefined();
    expect(addTransition(p, 'b', 'c', 'dissolve').project).toBe(p);
    expect(addTransition(p, 'a', 'missing', 'dissolve').project).toBe(p);
    const added = addTransition(p, 'a', 'b', 'dissolve');
    expect(added.transition).toBeDefined();
    const tr = added.transition!;
    expect(tr.fromClipId).toBe('a');
    expect(tr.toClipId).toBe('b');
    expect(tr.type).toBe('dissolve');
    expect(tr.durationUs).toBe(500_000);
    expect(added.project.transitions).toHaveLength(1);
    // Re-adding at the same cut updates the existing transition instead of duplicating.
    const updated = addTransition(added.project, 'a', 'b', 'wipeRight', 1 * US);
    expect(updated.project.transitions).toHaveLength(1);
    expect(updated.transition!.id).toBe(tr.id);
    expect(updated.transition!.type).toBe('wipeRight');
    expect(updated.transition!.durationUs).toBe(1_000_000);

    // Dropping a transition onto clips on different tracks is rejected.
    const audio = addAssetClip(p, makeAudioAsset({ durationUs: 4 * US }), { atUs: 4 * US })!;
    expect(addTransition(audio.project, 'b', audio.clip.id, 'dissolve').transition).toBeUndefined();
  });

  it('clamps transition duration to [0.1s, min(adjacent clip durations)]', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 4, 0.6)]);
    expect(addTransition(p, 'a', 'b', 'dissolve', 5 * US).transition!.durationUs).toBe(600_000);
    expect(addTransition(p, 'a', 'b', 'dissolve', 0).transition!.durationUs).toBe(MIN_TRANSITION_US);
    const updated = addTransition(p, 'a', 'b', 'dipBlack', 0.5 * US).project;
    const id = updated.transitions[0].id;
    // updateTransition also honours the 3s cap and the clip-size cap.
    const long = updateTransition(updated, id, { durationUs: 10 * US });
    expect(findClip(long, 'a')!.clip.durationUs).toBe(4 * US);
    expect(long.transitions[0].durationUs).toBe(600_000);
    const tiny = updateTransition(updated, id, { durationUs: 1 });
    expect(tiny.transitions[0].durationUs).toBe(MIN_TRANSITION_US);
    const retyped = updateTransition(updated, id, { type: 'slideLeft' });
    expect(retyped.transitions[0].type).toBe('slideLeft');
    expect(updateTransition(updated, 'missing', { type: 'dissolve' })).toBe(updated);
    expect(updateTransition(updated, id, {})).not.toBe(updated);
  });

  it('caps long transition durations at 3s in updateTransition when allowed by both clips', () => {
    const p = withClips([makeClip('a', 0, 6), makeClip('b', 6, 6)]);
    const project = addTransition(p, 'a', 'b', 'dissolve', 0.5 * US).project;
    const id = project.transitions[0].id;
    expect(updateTransition(project, id, { durationUs: 10 * US }).transitions[0].durationUs).toBe(3_000_000);
  });

  it('validateTransitions drops invalid entries, dedupes cuts and clamps durations', () => {
    const p = withClips([makeClip('a', 0, 2), makeClip('b', 2, 2), makeClip('c', 5, 2)], [
      makeClip('m', 0, 2, { kind: 'audio', assetId: 'asset-audio' }),
    ]);
    const audioClipId = p.tracks.find((t) => t.kind === 'audio')!.clips[0].id;
    const mixed: Project = {
      ...p,
      transitions: [
        { id: 'ok', fromClipId: 'a', toClipId: 'b', type: 'dissolve', durationUs: 5 * US },
        { id: 'dup', fromClipId: 'a', toClipId: 'b', type: 'wipeLeft', durationUs: 0.5 * US },
        { id: 'gap', fromClipId: 'b', toClipId: 'c', type: 'dissolve', durationUs: 0.5 * US },
        { id: 'reverse', fromClipId: 'b', toClipId: 'a', type: 'dissolve', durationUs: 0.5 * US },
        { id: 'dangling', fromClipId: 'a', toClipId: 'missing', type: 'dissolve', durationUs: 0.5 * US },
        { id: 'crossTrack', fromClipId: 'a', toClipId: audioClipId, type: 'dissolve', durationUs: 0.5 * US },
      ],
    };
    const valid = validateTransitions(mixed);
    expect(valid.map((t) => t.id)).toEqual(['ok']);
    expect(valid[0].durationUs).toBe(2_000_000);
    // Removing a transition.
    const withOne = addTransition(p, 'a', 'b').project;
    expect(removeTransition(withOne, withOne.transitions[0].id).transitions).toHaveLength(0);
    expect(removeTransition(withOne, 'missing')).toBe(withOne);
  });

  it('addTransition rejects clips shorter than the minimum transition window', () => {
    const p = withClips([makeClip('a', 0, 2), makeClip('b', 2, 0.05)]);
    expect(addTransition(p, 'a', 'b', 'dissolve').transition).toBeUndefined();
  });
});

describe('extractClipProject', () => {
  it('isolates a clip into a single starting-at-zero project and preserves clip data', () => {
    const p = withClips(
      [
        makeClip('a', 4, 3, {
          props: { ...DEFAULT_PROPS, scale: 1.25, opacity: 0.5 },
          keyframes: { scale: [kf(0, 1), kf(1, 1.5)] },
          fadeInUs: 0.2 * US,
          speed: 2,
          inUs: 1 * US,
        }),
        makeClip('b', 7, 2),
      ],
      [makeClip('m', 0, 5, { kind: 'audio', assetId: 'asset-audio' })],
    );
    const project = addTransition(p, 'a', 'b', 'dissolve', 0.4 * US).project;
    const extracted = extractClipProject(project, 'a')!;
    expect(extracted).not.toBeNull();
    expect(extracted.tracks).toHaveLength(1);
    const clip = extracted.tracks[0].clips[0];
    expect(clip.id).toBe('a');
    expect(clip.startUs).toBe(0);
    expect(clip.durationUs).toBe(3 * US);
    expect(clip.inUs).toBe(1 * US);
    expect(clip.speed).toBe(2);
    expect(clip.props.scale).toBe(1.25);
    expect(clip.props.opacity).toBe(0.5);
    expect(clip.fadeInUs).toBe(0.2 * US);
    expect(clip.keyframes.scale).toHaveLength(2);
    expect(extracted.transitions).toEqual([]);
    expect(extracted.tracks[0].clips).toHaveLength(1);
    expect([extracted.width, extracted.height, extracted.fps]).toEqual([project.width, project.height, project.fps]);
    expect(getProjectDuration(extracted)).toBe(3 * US);
    // Original project is untouched.
    expect(findClip(project, 'a')!.clip.startUs).toBe(4 * US);
    expect(project.tracks).toHaveLength(2);
    expect(project.transitions).toHaveLength(1);
  });

  it('keeps text clips and clears hidden/muted flags on the isolated track', () => {
    let p = createProject();
    p = addTrack(p, 'text').project;
    const added = createTextClip(p, { text: '标题\n第二行', atUs: 2 * US, durationUs: 2 * US });
    p = setTrackFlag(added.project, added.track.id, 'hidden', true);
    const extracted = extractClipProject(p, added.clip.id)!;
    expect(extracted.tracks).toHaveLength(1);
    expect(extracted.tracks[0].kind).toBe('text');
    expect(extracted.tracks[0].hidden).toBe(false);
    expect(extracted.tracks[0].clips[0].text).toBe('标题\n第二行');
    expect(extracted.tracks[0].clips[0].startUs).toBe(0);
  });

  it('returns null for an unknown clip', () => {
    expect(extractClipProject(createProject(), 'missing')).toBeNull();
  });
});

describe('project-level helpers', () => {
  it('setProjectAspect rescales x/y props and keyframes proportionally', () => {
    const p = withClips([
      makeClip('a', 0, 4, {
        props: { ...DEFAULT_PROPS, x: 96, y: 54, scale: 1.5 },
        keyframes: { x: [kf(0, 960), kf(1, -192)], y: [kf(0, 540)] },
      }),
    ]);
    expect(setProjectAspect(p, 1920, 1080)).toBe(p);
    const portrait = setProjectAspect(p, 1080, 1920);
    expect([portrait.width, portrait.height]).toEqual([1080, 1920]);
    const c = portrait.tracks[0].clips[0];
    expect(c.props.x).toBeCloseTo(54, 6);
    expect(c.props.y).toBeCloseTo(96, 6);
    expect(c.props.scale).toBe(1.5);
    expect(c.keyframes.x!.map((k) => k.value)).toEqual([540, -108]);
    expect(c.keyframes.y!.map((k) => k.value)).toEqual([960]);
    // Original is untouched.
    expect(p.tracks[0].clips[0].props.x).toBe(96);
    expect(p.tracks[0].clips[0].keyframes.x![0].value).toBe(960);
  });

  it('getProjectDuration spans every track, including audio', () => {
    const p = withClips(
      [makeClip('a', 0, 4), makeClip('b', 6, 2)],
      [makeClip('m', 2, 6, { kind: 'audio', assetId: 'asset-audio' })],
    );
    expect(secs(getProjectDuration(p))).toBe(8);
    expect(getProjectDuration(createProject())).toBe(0);
  });

  it('addTrack inserts overlay right above the main video, text on top and extra tracks at their group end', () => {
    const p = createProject();
    const overlay = addTrack(p, 'overlay');
    expect(overlay.project.tracks.map((t) => t.kind)).toEqual(['overlay', 'video', 'audio']);
    expect(overlay.track.name).toBe('叠加 1');
    const text = addTrack(overlay.project, 'text');
    expect(text.project.tracks.map((t) => t.kind)).toEqual(['text', 'overlay', 'video', 'audio']);
    const audio2 = addTrack(text.project, 'audio');
    expect(audio2.project.tracks.map((t) => t.kind)).toEqual(['text', 'overlay', 'video', 'audio', 'audio']);
    expect(audio2.track.name).toBe('音频 2');
    // Original list is not mutated.
    expect(p.tracks.map((t) => t.kind)).toEqual(['video', 'audio']);
  });

  it('setTrackFlag toggles muted/hidden on a track', () => {
    const p = createProject();
    const trackId = p.tracks[0].id;
    const muted = setTrackFlag(p, trackId, 'muted', true);
    expect(muted.tracks[0].muted).toBe(true);
    expect(muted.tracks[0].hidden).toBe(false);
    const hidden = setTrackFlag(p, trackId, 'hidden', true);
    expect(hidden.tracks[0].hidden).toBe(true);
    expect(setTrackFlag(p, 'missing', 'muted', true)).toBe(p);
  });

  it('renameProject trims names and falls back to the default name', () => {
    const p = createProject();
    expect(renameProject(p, '  夏日旅行  ').name).toBe('夏日旅行');
    expect(renameProject(p, '   ').name).toBe('未命名项目');
    expect(renameProject(p, '未命名项目')).toBe(p);
  });
});
