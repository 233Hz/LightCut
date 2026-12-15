import { describe, expect, it } from 'vitest';
import {
  buildTransitionIndex,
  clipFadeFactor,
  clipSourceTimeUs,
  collectAudioClips,
  getActiveWindow,
  getClipGainAt,
  getEntry,
  getTrackVisualState,
  transitionEnvelope,
  visualTrackOrder,
} from '../src/core/scene';
import {
  addTrack,
  addTransition,
  createProject,
  setClipSpeed,
  setTrackFlag,
} from '../src/core/project';
import type { Clip, Project, Transition, TransitionType } from '../src/core/types';
import { DEFAULT_PROPS } from '../src/core/types';
import { US } from '../src/core/time';
import { makeAudioAsset, makeClip, makeImageAsset, makeVideoAsset, withClips } from './helpers';

const props = (patch: Partial<typeof DEFAULT_PROPS> = {}) => ({ ...DEFAULT_PROPS, ...patch });

function projectWithTransition(
  type: TransitionType = 'dissolve',
  durationSec = 1,
  fromOverrides: Partial<Clip> = {},
  toOverrides: Partial<Clip> = {},
): Project {
  const p = withClips([
    makeClip('a', 0, 4, { assetId: 'asset-video', ...fromOverrides }),
    makeClip('b', 4, 4, { assetId: 'asset-video', ...toOverrides }),
  ]);
  return addTransition(p, 'a', 'b', type, durationSec * US).project;
}

describe('transition index and active windows', () => {
  it('links outgoing/incoming halves around a cut', () => {
    const p = projectWithTransition('dissolve', 1);
    const index = buildTransitionIndex(p);
    const a = getEntry(index, 'a');
    const b = getEntry(index, 'b');
    expect(a.incoming).toBeUndefined();
    expect(a.outgoing?.halfUs).toBe(500_000);
    expect(a.outgoing?.transition.type).toBe('dissolve');
    expect(b.incoming?.halfUs).toBe(500_000);
    expect(b.outgoing).toBeUndefined();
    const clipA = p.tracks[0].clips[0];
    const clipB = p.tracks[0].clips[1];
    // The active window extends by the half-window on the side of each transition.
    expect(getActiveWindow(clipA, a)).toEqual({ startUs: 0, endUs: 4_500_000 });
    expect(getActiveWindow(clipB, b)).toEqual({ startUs: 3_500_000, endUs: 8_000_000 });
    expect(getEntry(index, 'missing')).toEqual({});
  });

  it('supports chains where a middle clip has both incoming and outgoing transitions', () => {
    const p = withClips([makeClip('a', 0, 2), makeClip('b', 2, 2), makeClip('c', 4, 2)]);
    const chained = addTransition(addTransition(p, 'a', 'b', 'dissolve', 0.5 * US).project, 'b', 'c', 'dipBlack', 0.8 * US).project;
    const index = buildTransitionIndex(chained);
    expect(getEntry(index, 'b').incoming?.halfUs).toBe(250_000);
    expect(getEntry(index, 'b').outgoing?.halfUs).toBe(400_000);
    const b = chained.tracks[0].clips[1];
    expect(getActiveWindow(b, getEntry(index, 'b'))).toEqual({ startUs: 1_750_000, endUs: 4_400_000 });
  });

  it('ignores transitions that are dangling, cross-track, non-adjacent or zero-length', () => {
    const base = withClips([makeClip('a', 0, 4), makeClip('b', 4, 4), makeClip('c', 10, 4)]);
    const raw: Transition[] = [
      { id: 't1', fromClipId: 'a', toClipId: 'b', type: 'dissolve', durationUs: 1 * US },
      { id: 't2', fromClipId: 'b', toClipId: 'c', type: 'dissolve', durationUs: 1 * US },
      { id: 't3', fromClipId: 'a', toClipId: 'b', type: 'wipeLeft', durationUs: 0 },
      { id: 't4', fromClipId: 'a', toClipId: 'nope', type: 'dissolve', durationUs: 1 * US },
    ];
    const p: Project = { ...base, transitions: raw };
    const index = buildTransitionIndex(p);
    expect(index.get('a')?.outgoing?.transition.id).toBe('t1');
    expect(index.get('b')?.outgoing).toBeUndefined();
    expect(index.get('c')).toBeUndefined();
  });

  it('builds the rendering order from bottom to top, skipping the audio track', () => {
    let project = createProject();
    project = addTrack(project, 'text').project;
    project = addTrack(project, 'overlay').project;
    expect(project.tracks.map((t) => t.kind)).toEqual(['text', 'overlay', 'video', 'audio']);
    expect(visualTrackOrder(project).map((t) => t.kind)).toEqual(['video', 'overlay', 'text']);
  });
});

describe('clipFadeFactor', () => {
  it('is 1 outside the clip or when no fades are configured', () => {
    const clip = makeClip('a', 10, 4);
    expect(clipFadeFactor(clip, 0)).toBe(1);
    expect(clipFadeFactor(clip, 11 * US)).toBe(1);
    expect(clipFadeFactor(clip, 9.5 * US)).toBe(1);
    expect(clipFadeFactor(clip, 14 * US)).toBe(1);
  });

  it('ramps in and out linearly inside the nominal range only', () => {
    const clip = makeClip('a', 0, 4, { fadeInUs: 1 * US, fadeOutUs: 2 * US });
    expect(clipFadeFactor(clip, 0)).toBe(0);
    expect(clipFadeFactor(clip, 0.5 * US)).toBeCloseTo(0.5, 6);
    expect(clipFadeFactor(clip, 1 * US)).toBe(1);
    expect(clipFadeFactor(clip, 2 * US)).toBe(1);
    // Fade-out spans the last 2s (local 2..4).
    expect(clipFadeFactor(clip, 3 * US)).toBeCloseTo(0.5, 6);
    expect(clipFadeFactor(clip, 3.6 * US)).toBeCloseTo(0.2, 6);
    // Outside the nominal range (transition handles) the fade factor does not apply.
    expect(clipFadeFactor(clip, -0.25 * US)).toBe(1);
    expect(clipFadeFactor(clip, 4 * US)).toBe(1);
  });

  it('multiplies overlapping fade-in and fade-out ramps', () => {
    const clip = makeClip('a', 0, 2, { fadeInUs: 2 * US, fadeOutUs: 2 * US });
    expect(clipFadeFactor(clip, 1 * US)).toBeCloseTo(0.25, 6);
    expect(clipFadeFactor(clip, 0.5 * US)).toBeCloseTo(0.25 * 0.75, 6);
  });
});

describe('transitionEnvelope', () => {
  const crossfades: TransitionType[] = ['dissolve', 'wipeLeft', 'wipeRight', 'slideLeft', 'slideRight'];
  const dips: TransitionType[] = ['dipBlack', 'dipWhite'];

  it('crossfades use equal-power cosine/sine curves', () => {
    for (const type of crossfades) {
      expect(transitionEnvelope(type, 'from', 0)).toBeCloseTo(1, 6);
      expect(transitionEnvelope(type, 'to', 0)).toBeCloseTo(0, 6);
      expect(transitionEnvelope(type, 'from', 0.5)).toBeCloseTo(Math.SQRT1_2, 6);
      expect(transitionEnvelope(type, 'to', 0.5)).toBeCloseTo(Math.SQRT1_2, 6);
      expect(transitionEnvelope(type, 'from', 1)).toBeCloseTo(0, 6);
      expect(transitionEnvelope(type, 'to', 1)).toBeCloseTo(1, 6);
      for (const p of [0.1, 0.25, 0.6, 0.9]) {
        const from = transitionEnvelope(type, 'from', p);
        const to = transitionEnvelope(type, 'to', p);
        expect(from * from + to * to).toBeCloseTo(1, 6);
      }
    }
  });

  it('dip transitions pass through zero at the midpoint', () => {
    for (const type of dips) {
      expect(transitionEnvelope(type, 'from', 0)).toBe(1);
      expect(transitionEnvelope(type, 'from', 0.25)).toBeCloseTo(0.5, 6);
      expect(transitionEnvelope(type, 'from', 0.5)).toBe(0);
      expect(transitionEnvelope(type, 'from', 0.75)).toBe(0);
      expect(transitionEnvelope(type, 'from', 1)).toBe(0);
      expect(transitionEnvelope(type, 'to', 0)).toBe(0);
      expect(transitionEnvelope(type, 'to', 0.5)).toBe(0);
      expect(transitionEnvelope(type, 'to', 0.75)).toBeCloseTo(0.5, 6);
      expect(transitionEnvelope(type, 'to', 1)).toBe(1);
    }
  });

  it('clamps progress outside 0..1', () => {
    expect(transitionEnvelope('dissolve', 'from', -2)).toBe(1);
    expect(transitionEnvelope('dissolve', 'to', 3)).toBe(1);
    expect(transitionEnvelope('dipBlack', 'from', -1)).toBe(1);
    expect(transitionEnvelope('dipBlack', 'to', 2)).toBe(1);
  });
});

describe('getClipGainAt', () => {
  it('applies static volume inside the active window and silence outside', () => {
    const p = withClips([makeClip('a', 0, 4, { props: props({ volume: 0.8 }) })]);
    const index = buildTransitionIndex(p);
    const clip = p.tracks[0].clips[0];
    const entry = getEntry(index, 'a');
    expect(getClipGainAt(clip, entry, -1)).toBe(0);
    expect(getClipGainAt(clip, entry, 0)).toBeCloseTo(0.8, 6);
    expect(getClipGainAt(clip, entry, 2 * US)).toBeCloseTo(0.8, 6);
    expect(getClipGainAt(clip, entry, 3.999 * US)).toBeCloseTo(0.8, 6);
    expect(getClipGainAt(clip, entry, 4 * US)).toBe(0);
  });

  it('mixes equal-power fades across a dissolve', () => {
    const p = projectWithTransition('dissolve', 1, { props: props({ volume: 0.8 }) }, { props: props({ volume: 0.5 }) });
    const index = buildTransitionIndex(p);
    const [a, b] = p.tracks[0].clips;
    const entryA = getEntry(index, 'a');
    const entryB = getEntry(index, 'b');
    // Window 3.5..4.5, cut at 4s.
    expect(getClipGainAt(a, entryA, 3.5 * US)).toBeCloseTo(0.8, 6);
    expect(getClipGainAt(b, entryB, 3.5 * US)).toBeCloseTo(0, 6);
    expect(getClipGainAt(a, entryA, 3.75 * US)).toBeCloseTo(0.8 * Math.cos(Math.PI / 8), 6);
    expect(getClipGainAt(b, entryB, 3.75 * US)).toBeCloseTo(0.5 * Math.sin(Math.PI / 8), 6);
    expect(getClipGainAt(a, entryA, 4 * US)).toBeCloseTo(0.8 * Math.SQRT1_2, 6);
    expect(getClipGainAt(b, entryB, 4 * US)).toBeCloseTo(0.5 * Math.SQRT1_2, 6);
    expect(getClipGainAt(a, entryA, 4.25 * US)).toBeCloseTo(0.8 * Math.sin(Math.PI / 8), 6);
    expect(getClipGainAt(b, entryB, 4.25 * US)).toBeCloseTo(0.5 * Math.cos(Math.PI / 8), 6);
    // After the window, only the incoming clip remains.
    expect(getClipGainAt(a, entryA, 4.5 * US)).toBe(0);
    expect(getClipGainAt(b, entryB, 4.5 * US)).toBeCloseTo(0.5, 6);
    expect(getClipGainAt(b, entryB, 8 * US)).toBe(0);
  });

  it('silences both sides at the midpoint of a dip transition', () => {
    for (const type of ['dipBlack', 'dipWhite'] as const) {
      const p = projectWithTransition(type, 1, { props: props({ volume: 1 }) }, { props: props({ volume: 1 }) });
      const index = buildTransitionIndex(p);
      const [a, b] = p.tracks[0].clips;
      expect(getClipGainAt(a, getEntry(index, 'a'), 4 * US)).toBe(0);
      expect(getClipGainAt(b, getEntry(index, 'b'), 4 * US)).toBe(0);
      expect(getClipGainAt(a, getEntry(index, 'a'), 3.75 * US)).toBeCloseTo(0.5, 6);
      expect(getClipGainAt(b, getEntry(index, 'b'), 3.75 * US)).toBe(0);
      expect(getClipGainAt(a, getEntry(index, 'a'), 4.25 * US)).toBe(0);
      expect(getClipGainAt(b, getEntry(index, 'b'), 4.25 * US)).toBeCloseTo(0.5, 6);
    }
  });

  it('combines volume keyframes, clip fades and transition envelopes', () => {
    const p = withClips([
      makeClip('a', 0, 4, {
        fadeInUs: 2 * US,
        keyframes: {
          volume: [
            { id: 'k0', timeUs: 0, value: 1, easing: 'linear' },
            { id: 'k1', timeUs: 2 * US, value: 0.2, easing: 'linear' },
          ],
        },
      }),
    ]);
    const index = buildTransitionIndex(p);
    const clip = p.tracks[0].clips[0];
    const entry = getEntry(index, 'a');
    // At 1s: volume ramps 1 -> 0.2 (sampled 0.6), fade-in 1/2 = 0.5.
    expect(getClipGainAt(clip, entry, 1 * US)).toBeCloseTo(0.3, 6);
    expect(getClipGainAt(clip, entry, 0)).toBe(0);
    expect(getClipGainAt(clip, entry, 2 * US)).toBeCloseTo(0.2, 6);
    // Volume is clamped to [0, 2].
    const loud = withClips([makeClip('l', 0, 2, { props: props({ volume: 5 }) })]);
    const loudClip = loud.tracks[0].clips[0];
    expect(getClipGainAt(loudClip, {}, 1 * US)).toBe(2);
    expect(getClipGainAt(loudClip, {}, 3 * US)).toBe(0);
  });

  it('does not apply clip fades to transition-only handle regions', () => {
    const base = withClips([
      makeClip('a', 0, 4, { props: props({ volume: 1 }) }),
      makeClip('b', 4, 4, { fadeInUs: 1 * US }),
    ]);
    const p = addTransition(base, 'a', 'b', 'dissolve', 1 * US).project;
    const index = buildTransitionIndex(p);
    const b = p.tracks[0].clips[1];
    const entry = getEntry(index, 'b');
    // Handle region before the cut: fully ramped (no nominal fade) and within the incoming envelope.
    const before = getClipGainAt(b, entry, 3.75 * US);
    expect(before).toBeCloseTo(Math.sin(Math.PI / 8), 6);
    // At the nominal start the fade-in restarts from zero.
    expect(getClipGainAt(b, entry, 4 * US)).toBe(0);
    expect(getClipGainAt(b, entry, 4.5 * US)).toBeCloseTo(0.5, 6);
    // No transition index: the clip is not audible before its start.
    expect(getClipGainAt(b, {}, 3.9 * US)).toBe(0);
  });
});

describe('clipSourceTimeUs', () => {
  it('maps timeline time to source time including speed, in-point and handles', () => {
    const clip = makeClip('a', 4, 4, { inUs: 2 * US, speed: 2 });
    expect(clipSourceTimeUs(clip, 4 * US)).toBe(2 * US);
    expect(clipSourceTimeUs(clip, 5 * US)).toBe(4 * US);
    expect(clipSourceTimeUs(clip, 3.5 * US)).toBe(1 * US);
    expect(clipSourceTimeUs(clip, 8 * US)).toBe(10 * US);
  });
});

describe('getTrackVisualState', () => {
  it('returns single clips inside the nominal range and null outside', () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 6, 2)]);
    const track = p.tracks[0];
    const index = buildTransitionIndex(p);
    expect(getTrackVisualState(p, track, 0, index)).toMatchObject({ kind: 'single', clip: { id: 'a' } });
    expect(getTrackVisualState(p, track, 4.5 * US, index)).toBeNull();
    expect(getTrackVisualState(p, track, 6 * US, index)).toMatchObject({ kind: 'single', clip: { id: 'b' } });
    expect(getTrackVisualState(p, track, 7.99 * US, index)).toMatchObject({ kind: 'single', clip: { id: 'b' } });
    expect(getTrackVisualState(p, track, 8 * US, index)).toBeNull();
    expect(getTrackVisualState(p, track, -1, index)).toBeNull();
  });

  it('returns a transition state centred on the cut with linear progress', () => {
    const p = projectWithTransition('wipeLeft', 1);
    const track = p.tracks[0].clips;
    const index = buildTransitionIndex(p);
    const trackObj = p.tracks[0];
    const at = (sec: number) => getTrackVisualState(p, trackObj, sec * US, index);

    // Before the window: only a is active.
    expect(at(3.49)).toMatchObject({ kind: 'single', clip: { id: 'a' } });
    const start = at(3.5);
    expect(start).toMatchObject({ kind: 'transition', transition: { type: 'wipeLeft' } });
    if (start?.kind === 'transition') {
      expect(start.from.id).toBe('a');
      expect(start.to.id).toBe('b');
      expect(start.progress).toBeCloseTo(0, 6);
      expect(start.fromEntry.outgoing?.halfUs).toBe(500_000);
      expect(start.toEntry.incoming?.halfUs).toBe(500_000);
    }
    const quarter = at(3.75);
    if (quarter?.kind === 'transition') expect(quarter.progress).toBeCloseTo(0.25, 6);
    else throw new Error('expected transition state');
    const mid = at(4);
    if (mid?.kind === 'transition') expect(mid.progress).toBeCloseTo(0.5, 6);
    else throw new Error('expected transition state');
    const late = at(4.49);
    if (late?.kind === 'transition') expect(late.progress).toBeCloseTo(0.99, 6);
    else throw new Error('expected transition state');
    // At cut + half the window is over and only b remains.
    expect(at(4.5)).toMatchObject({ kind: 'single', clip: { id: 'b' } });
    expect(at(8.2)).toBeNull();
    expect(track).toHaveLength(2);
  });

  it('picks the correct pair when two transitions are chained', () => {
    const p = withClips([makeClip('a', 0, 2), makeClip('b', 2, 2), makeClip('c', 4, 2)]);
    const chained = addTransition(addTransition(p, 'a', 'b', 'dissolve', 0.5 * US).project, 'b', 'c', 'slideRight', 1 * US).project;
    const index = buildTransitionIndex(chained);
    const track = chained.tracks[0];
    // 1.9s: a->b window is 1.75..2.25 (progress 0.3).
    const first = getTrackVisualState(chained, track, 1.9 * US, index);
    expect(first).toMatchObject({ kind: 'transition', transition: { type: 'dissolve' }, from: { id: 'a' }, to: { id: 'b' } });
    if (first?.kind === 'transition') expect(first.progress).toBeCloseTo(0.3, 6);
    // 2.1s: still a->b (progress 0.7), not b->c.
    const stillFirst = getTrackVisualState(chained, track, 2.1 * US, index);
    expect(stillFirst).toMatchObject({ kind: 'transition', transition: { type: 'dissolve' } });
    // 3.6s: b is nominal and outside of the b->c window (3.5..4.5? window is 3.5..4.5).
    expect(getTrackVisualState(chained, track, 3.4 * US, index)).toMatchObject({ kind: 'single', clip: { id: 'b' } });
    const second = getTrackVisualState(chained, track, 3.6 * US, index);
    expect(second).toMatchObject({ kind: 'transition', transition: { type: 'slideRight' }, from: { id: 'b' }, to: { id: 'c' } });
    if (second?.kind === 'transition') expect(second.progress).toBeCloseTo(0.1, 6);
    // 4.5s: window ended (inclusive start, exclusive end).
    expect(getTrackVisualState(chained, track, 4.5 * US, index)).toMatchObject({ kind: 'single', clip: { id: 'c' } });
    // 4.4s is still inside the b->c window.
    expect(getTrackVisualState(chained, track, 4.4 * US, index)).toMatchObject({ kind: 'transition' });
  });

  it('skips hidden tracks and audio tracks', () => {
    const p = projectWithTransition('dissolve', 1);
    const index = buildTransitionIndex(p);
    const video = p.tracks.find((t) => t.kind === 'video')!;
    const hidden = setTrackFlag(p, video.id, 'hidden', true);
    expect(getTrackVisualState(hidden, hidden.tracks[0], 2 * US, index)).toBeNull();
    expect(getTrackVisualState(hidden, hidden.tracks[0], 4 * US, index)).toBeNull();
    const audio = p.tracks.find((t) => t.kind === 'audio')!;
    expect(getTrackVisualState(p, audio, 1 * US, index)).toBeNull();
  });

  it('a transition still renders when one endpoint clip was speed-adjusted (adjacency preserved)', () => {
    const p = projectWithTransition('dissolve', 0.5);
    const faster = setClipSpeed(p, 'a', 2);
    const index = buildTransitionIndex(faster);
    const track = faster.tracks[0];
    // a now spans 0..2, b spans 2..6, half-window 0.25s.
    const t = 2.125 * US;
    const state = getTrackVisualState(faster, track, t, index);
    expect(state).toMatchObject({ kind: 'transition', transition: { type: 'dissolve' }, from: { id: 'a' }, to: { id: 'b' } });
    if (state?.kind === 'transition') expect(state.progress).toBeCloseTo(0.75, 6);
  });
});

describe('collectAudioClips', () => {
  it('collects audio clips and video clips with audio, skipping muted tracks', () => {
    const p = createProject();
    const videoTrack = p.tracks.find((t) => t.kind === 'video')!;
    const audioTrack = p.tracks.find((t) => t.kind === 'audio')!;
    const assets = {
      'asset-video': makeVideoAsset(),
      'asset-silent': makeVideoAsset({ id: 'asset-silent', hasAudioTrack: false }),
      'asset-audio': makeAudioAsset(),
      'asset-image': makeImageAsset(),
    };
    videoTrack.clips.push(
      makeClip('v1', 0, 2, { trackId: videoTrack.id, assetId: 'asset-video' }),
      makeClip('v2', 2, 2, { trackId: videoTrack.id, assetId: 'asset-silent' }),
      makeClip('img', 4, 2, { trackId: videoTrack.id, assetId: 'asset-image', kind: 'image' }),
    );
    audioTrack.clips.push(makeClip('a1', 0, 2, { trackId: audioTrack.id, assetId: 'asset-audio', kind: 'audio' }));
    expect(collectAudioClips(p, assets).map((c) => c.id)).toEqual(['v1', 'a1']);

    const mutedAudio = setTrackFlag(p, audioTrack.id, 'muted', true);
    expect(collectAudioClips(mutedAudio, assets).map((c) => c.id)).toEqual(['v1']);

    // Hidden tracks still play audio (hidden only affects visuals).
    const hiddenVideo = setTrackFlag(p, videoTrack.id, 'hidden', true);
    expect(collectAudioClips(hiddenVideo, assets).map((c) => c.id)).toEqual(['v1', 'a1']);

    const bothMuted = setTrackFlag(mutedAudio, videoTrack.id, 'muted', true);
    expect(collectAudioClips(bothMuted, assets)).toEqual([]);
  });
});
