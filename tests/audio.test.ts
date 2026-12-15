import { describe, expect, it } from 'vitest';
import {
  buildAudioSegments,
  schedulePreviewAudio,
  stopPreviewAudio,
  type AudioRuntimeProvider,
  type PreviewAudioNode,
} from '../src/core/audio';
import {
  addTransition,
  createProject,
  setClipPreservePitch,
  setClipSpeed,
  setTrackFlag,
} from '../src/core/project';
import type { Asset, Clip, Project } from '../src/core/types';
import { DEFAULT_PROPS } from '../src/core/types';
import { US } from '../src/core/time';
import { makeAudioAsset, makeClip, makeImageAsset, makeVideoAsset, secs, withClips } from './helpers';

function fakeBuffer(durationSec: number): AudioBuffer {
  return { duration: durationSec } as unknown as AudioBuffer;
}

interface ProviderSpy {
  provider: AudioRuntimeProvider;
  calls: { original: number; stretched: number[] };
}

function makeProvider(options: {
  buffer?: AudioBuffer | null;
  stretched?: ((speed: number) => AudioBuffer | null) | undefined;
} = {}): ProviderSpy {
  const buffer = options.buffer === undefined ? fakeBuffer(10) : options.buffer;
  const calls = { original: 0, stretched: [] as number[] };
  const provider: AudioRuntimeProvider = {
    async getAudioBuffer() {
      calls.original += 1;
      return buffer;
    },
    async getStretchedBuffer(_assetId, speed) {
      calls.stretched.push(speed);
      return options.stretched ? options.stretched(speed) : null;
    },
  };
  return { provider, calls };
}

const assets: Record<string, Asset> = {
  'asset-video': makeVideoAsset(),
  'asset-silent': makeVideoAsset({ id: 'asset-silent', hasAudioTrack: false }),
  'asset-audio': makeAudioAsset(),
  'asset-image': makeImageAsset(),
};

const audioClip = (id: string, startSec: number, durSec: number, over: Partial<Clip> = {}): Clip =>
  makeClip(id, startSec, durSec, {
    kind: 'audio',
    assetId: 'asset-audio',
    props: { ...DEFAULT_PROPS },
    ...over,
  });

describe('buildAudioSegments', () => {
  it('schedules a 1x clip from its timeline position with buffer content clamped to its duration', async () => {
    const p = withClips([makeClip('a', 2, 4)]);
    const { provider } = makeProvider();
    const segs = await buildAudioSegments(p, assets, provider, 0, 20 * US);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({
      clipId: 'a',
      assetId: 'asset-video',
      startUs: 2_000_000,
      endUs: 6_000_000,
      offsetSec: 0,
      playbackRate: 1,
    });
    expect(segs[0].bufferDurSec).toBeCloseTo(4, 6);
  });

  it('applies the in-point as buffer offset', async () => {
    const p = withClips([makeClip('a', 0, 3, { inUs: 4 * US })]);
    const { provider } = makeProvider();
    const [seg] = await buildAudioSegments(p, assets, provider, 0, 20 * US);
    expect(seg.offsetSec).toBe(4);
    expect(seg.startUs).toBe(0);
    expect(seg.endUs).toBe(3_000_000);
    expect(seg.bufferDurSec).toBeCloseTo(3, 6);
  });

  it('varispeed: speed > 1 plays faster and stops at the end of the decoded buffer', async () => {
    // 4s output at 2x consumes 8s of a 10s buffer.
    const short = withClips([makeClip('a', 0, 4, { speed: 2 })]);
    const spy = makeProvider();
    const [seg] = await buildAudioSegments(short, assets, spy.provider, 0, 20 * US);
    expect(seg.playbackRate).toBe(2);
    expect(seg.bufferDurSec).toBeCloseTo(8, 6);
    expect(seg.endUs).toBe(4_000_000);
    // Stretch was attempted (preservePitch defaults to true) and fell back to varispeed.
    expect(spy.calls.stretched).toEqual([2]);
    expect(spy.calls.original).toBe(1);

    // 20s output from a 10s buffer at 2x only yields 5s of real playback.
    const long = withClips([makeClip('a', 0, 20, { speed: 2 })]);
    const [segLong] = await buildAudioSegments(long, assets, makeProvider().provider, 0, 30 * US);
    expect(segLong.endUs).toBe(5_000_000);
    expect(segLong.bufferDurSec).toBeCloseTo(10, 6);
  });

  it('varispeed: speed < 1 stretches real time relative to buffer content', async () => {
    const p = withClips([makeClip('a', 0, 4, { speed: 0.5, preservePitch: false })]);
    const spy = makeProvider();
    const [seg] = await buildAudioSegments(p, assets, spy.provider, 0, 20 * US);
    expect(spy.calls.stretched).toEqual([]);
    expect(seg.playbackRate).toBe(0.5);
    // 4s of timeline at 0.5x consumes 2s of buffer content.
    expect(seg.bufferDurSec).toBeCloseTo(2, 6);
    expect(seg.startUs).toBe(0);
    expect(seg.endUs).toBe(4_000_000);
  });

  it('accounts for in-point and speed together and truncates at buffer end', async () => {
    const p = withClips([makeClip('a', 2, 4, { speed: 2, inUs: 3 * US })]);
    const spy = makeProvider();
    const [seg] = await buildAudioSegments(p, assets, spy.provider, 0, 20 * US);
    expect(seg.startUs).toBe(2_000_000);
    expect(seg.offsetSec).toBe(3);
    expect(seg.playbackRate).toBe(2);
    // 7s of buffer left at 2x -> 3.5s of timeline.
    expect(seg.endUs).toBe(5_500_000);
    expect(seg.bufferDurSec).toBeCloseTo(7, 6);
  });

  it('uses the WSOLA-stretched buffer at playbackRate 1 when preservePitch is on', async () => {
    const p = withClips([makeClip('a', 0, 2, { speed: 2, inUs: 2 * US })]);
    const spy = makeProvider({ stretched: () => fakeBuffer(5) });
    const [seg] = await buildAudioSegments(p, assets, spy.provider, 0, 20 * US);
    expect(spy.calls.stretched).toEqual([2]);
    expect(spy.calls.original).toBe(0);
    expect(seg.playbackRate).toBe(1);
    // Source 2s maps to 1s inside the 2x-stretched buffer.
    expect(seg.offsetSec).toBeCloseTo(1, 6);
    expect(seg.startUs).toBe(0);
    expect(seg.endUs).toBe(2_000_000);
    expect(seg.bufferDurSec).toBeCloseTo(2, 6);
  });

  it('does not request a stretched buffer for 1x or when preservePitch is off', async () => {
    const oneX = withClips([makeClip('a', 0, 2, { speed: 1 })]);
    const spy1 = makeProvider({ stretched: () => fakeBuffer(2) });
    await buildAudioSegments(oneX, assets, spy1.provider, 0, 20 * US);
    expect(spy1.calls.stretched).toEqual([]);

    const off = setClipPreservePitch(withClips([makeClip('a', 0, 2, { speed: 2 })]), 'a', false);
    const spy2 = makeProvider({ stretched: () => fakeBuffer(1) });
    const [seg] = await buildAudioSegments(off, assets, spy2.provider, 0, 20 * US);
    expect(spy2.calls.stretched).toEqual([]);
    expect(seg.playbackRate).toBe(2);
  });

  it('pre-rolls transition handles when source is available and delays otherwise', async () => {
    // 1s dissolve -> 0.5s extension on each side of the cut at 4s.
    const build = (bOverrides: Partial<Clip>) => {
      const p = withClips([makeClip('a', 0, 4), makeClip('b', 4, 4, bOverrides)]);
      return addTransition(p, 'a', 'b', 'dissolve', 1 * US).project;
    };
    const run = async (project: Project) => buildAudioSegments(project, assets, makeProvider().provider, 0, 20 * US);

    // With 1s of source handle: b starts early at 3.5s reading from 0.5s of its buffer.
    const withHandle = (await run(build({ inUs: 1 * US }))).filter((s) => s.clipId === 'b');
    expect(withHandle).toHaveLength(1);
    expect(withHandle[0]).toMatchObject({ startUs: 3_500_000, endUs: 8_000_000, offsetSec: 0.5 });
    expect(withHandle[0].bufferDurSec).toBeCloseTo(4.5, 6);

    const outgoing = (await run(build({ inUs: 1 * US }))).filter((s) => s.clipId === 'a');
    // a plays 0.5s past its cut for the outgoing half of the transition.
    expect(outgoing[0]).toMatchObject({ startUs: 0, endUs: 4_500_000, offsetSec: 0 });
    expect(outgoing[0].bufferDurSec).toBeCloseTo(4.5, 6);

    // No source handle: the start is delayed until the source begins at the cut (4s).
    const noHandle = (await run(build({}))).filter((s) => s.clipId === 'b');
    expect(noHandle[0]).toMatchObject({ startUs: 4_000_000, endUs: 8_000_000, offsetSec: 0 });
    expect(noHandle[0].bufferDurSec).toBeCloseTo(4, 6);

    // Partial handle (0.25s): starts 0.25s late inside the handle, at 3.75s.
    const partial = (await run(build({ inUs: 0.25 * US }))).filter((s) => s.clipId === 'b');
    expect(partial[0]).toMatchObject({ startUs: 3_750_000, endUs: 8_000_000, offsetSec: 0 });
    expect(partial[0].bufferDurSec).toBeCloseTo(4.25, 6);
  });

  it('pre-roll with speed uses source handle availability in source time', async () => {
    // Incoming handle: b starts at 4s with 1s transition -> 0.5s output handle before the cut.
    // At 2x that needs 1.0s of source before inUs, but only inUs=0.25s exists, so the
    // start is delayed by the missing 0.75s of source = 0.375s of output.
    const p = withClips([
      makeClip('a', 0, 4, { speed: 1 }),
      makeClip('b', 4, 4, { inUs: 0.25 * US, speed: 2 }),
    ]);
    const project = addTransition(p, 'a', 'b', 'dissolve', 1 * US).project;
    const spy = makeProvider();
    const segs = (await buildAudioSegments(project, assets, spy.provider, 0, 20 * US)).filter((s) => s.clipId === 'b');
    expect(segs).toHaveLength(1);
    expect(segs[0].startUs).toBe(3_875_000);
    expect(segs[0].offsetSec).toBe(0);
    expect(segs[0].playbackRate).toBe(2);
    // Reads from the start of the source to the cut at 2x: 0.25/2 + 4*2 = 8.125s of source in 4.125s.
    expect(segs[0].bufferDurSec).toBeCloseTo(8.25, 6);
    expect(segs[0].startUs + Math.round((segs[0].bufferDurSec / segs[0].playbackRate) * US)).toBe(8_000_000);
  });

  it('restricts segments to the requested [fromUs, toUs) window', async () => {
    const p = withClips([makeClip('a', 0, 4), makeClip('b', 4, 8, { inUs: 1 * US })]);
    const project = addTransition(p, 'a', 'b', 'dissolve', 1 * US).project;
    const provider = makeProvider().provider;

    const mid = await buildAudioSegments(project, assets, provider, 5 * US, 6 * US);
    expect(mid.map((s) => s.clipId)).toEqual(['b']);
    expect(mid[0]).toMatchObject({ startUs: 5_000_000, endUs: 6_000_000, offsetSec: 2 });
    expect(mid[0].bufferDurSec).toBeCloseTo(1, 6);

    // a's active window ends at 4.5s, so a window starting at 5s skips it.
    const late = await buildAudioSegments(project, assets, provider, 6 * US, 20 * US);
    expect(late.map((s) => s.clipId)).toEqual(['b']);
    expect(late[0]).toMatchObject({ startUs: 6_000_000, endUs: 12_000_000, offsetSec: 3 });
    expect(late[0].bufferDurSec).toBeCloseTo(6, 6);

    // Windows shorter than 1ms are ignored.
    const tiny = await buildAudioSegments(project, assets, provider, 10 * US, 10 * US + 500);
    expect(tiny).toEqual([]);

    // fromUs before the timeline includes the full pre-roll of the outgoing clip.
    const full = await buildAudioSegments(project, assets, provider, 0, 6 * US);
    expect(full.map((s) => [s.clipId, s.startUs, s.endUs])).toEqual([
      ['a', 0, 4_500_000],
      ['b', 3_500_000, 6_000_000],
    ]);
  });

  it('skips muted tracks, silent videos, images and clips with missing sources', async () => {
    const project = createProject();
    const video = project.tracks.find((t) => t.kind === 'video')!;
    const audio = project.tracks.find((t) => t.kind === 'audio')!;
    video.clips.push(
      makeClip('v', 0, 2, { trackId: video.id, assetId: 'asset-video' }),
      makeClip('silent', 2, 2, { trackId: video.id, assetId: 'asset-silent' }),
      makeClip('img', 4, 2, { trackId: video.id, assetId: 'asset-image', kind: 'image' }),
      makeClip('orphan', 6, 2, { trackId: video.id, assetId: 'missing-asset' }),
    );
    audio.clips.push(audioClip('m', 0, 2, { trackId: audio.id }));
    const provider = makeProvider().provider;

    let segs = await buildAudioSegments(project, assets, provider, 0, 20 * US);
    expect(segs.map((s) => s.clipId).sort()).toEqual(['m', 'v']);

    segs = await buildAudioSegments(setTrackFlag(project, audio.id, 'muted', true), assets, provider, 0, 20 * US);
    expect(segs.map((s) => s.clipId)).toEqual(['v']);

    segs = await buildAudioSegments(setTrackFlag(project, video.id, 'muted', true), assets, provider, 0, 20 * US);
    expect(segs.map((s) => s.clipId)).toEqual(['m']);

    // Hidden tracks remain audible; muted is independent.
    segs = await buildAudioSegments(setTrackFlag(project, video.id, 'hidden', true), assets, provider, 0, 20 * US);
    expect(segs.map((s) => s.clipId).sort()).toEqual(['m', 'v']);

    segs = await buildAudioSegments(setTrackFlag(setTrackFlag(project, video.id, 'muted', true), audio.id, 'muted', true), assets, provider, 0, 20 * US);
    expect(segs).toEqual([]);
  });

  it('returns nothing when the asset has no decoded buffer', async () => {
    const p = withClips([makeClip('a', 0, 4)]);
    const spy = makeProvider({ buffer: null, stretched: () => null });
    expect(await buildAudioSegments(p, assets, spy.provider, 0, 20 * US)).toEqual([]);
    // Empty project and zero-length window are trivially empty.
    expect(await buildAudioSegments(createProject(), assets, spy.provider, 0, 20 * US)).toEqual([]);
    expect(await buildAudioSegments(p, assets, spy.provider, 1 * US, 1 * US)).toEqual([]);
  });

  it('speed edits shorten or lengthen the scheduled segment accordingly', async () => {
    const base = withClips([makeClip('a', 0, 4, { preservePitch: false })]);
    const faster = buildAudioSegments(setClipSpeed(base, 'a', 2), assets, makeProvider().provider, 0, 20 * US);
    const [seg] = await faster;
    // setClipSpeed also ripples nothing here; a is now 2s long and plays 4s of buffer at 2x.
    expect(seg.playbackRate).toBe(2);
    expect(seg.startUs).toBe(0);
    expect(seg.endUs).toBe(2_000_000);
    expect(seg.bufferDurSec).toBeCloseTo(4, 6);

    const slower = await buildAudioSegments(setClipSpeed(base, 'a', 0.5), assets, makeProvider().provider, 0, 20 * US);
    expect(slower[0].playbackRate).toBe(0.5);
    expect(secs(slower[0].endUs)).toBe(8);
    expect(slower[0].bufferDurSec).toBeCloseTo(4, 6);
  });
});

describe('schedulePreviewAudio / stopPreviewAudio', () => {
  function makeFakeContext() {
    const created: {
      sources: { playbackRate: { value: number }; started: number[][] | null; buffer: AudioBuffer | null; stopped: boolean; connectedTo: unknown[]; disconnected: boolean }[];
      gains: { gain: { value: number }; connectedTo: unknown[]; disconnected: boolean }[];
      destination: unknown;
    } = { sources: [], gains: [], destination: { name: 'destination' } };
    const ctx = {
      createBufferSource() {
        const src = {
          buffer: null as AudioBuffer | null,
          playbackRate: { value: 1 },
          onended: null as null | (() => void),
          started: null as number[][] | null,
          stopped: false,
          connectedTo: [] as unknown[],
          disconnected: false,
          connect(dest: unknown) {
            src.connectedTo.push(dest);
          },
          disconnect() {
            src.disconnected = true;
          },
          start(...args: number[]) {
            src.started = [args];
          },
          stop() {
            src.stopped = true;
          },
        };
        created.sources.push(src);
        return src;
      },
      createGain() {
        const gain = {
          gain: { value: 0.5 },
          connectedTo: [] as unknown[],
          disconnected: false,
          connect(dest: unknown) {
            gain.connectedTo.push(dest);
          },
          disconnect() {
            gain.disconnected = true;
          },
        };
        created.gains.push(gain);
        return gain;
      },
    };
    return { ctx: ctx as unknown as AudioContext, created };
  }

  it('schedules each segment at its anchor-relative time with its buffer, offset and rate', () => {
    const { ctx, created } = makeFakeContext();
    const bufferA = fakeBuffer(10);
    const bufferB = fakeBuffer(5);
    const segments = [
      { clipId: 'a', assetId: 'va', startUs: 2_000_000, endUs: 4_000_000, offsetSec: 0.5, bufferDurSec: 1.5, playbackRate: 2, buffer: bufferA },
      { clipId: 'b', assetId: 'vb', startUs: 2_500_000, endUs: 4_000_000, offsetSec: 0, bufferDurSec: 1.5, playbackRate: 1, buffer: bufferB },
    ];
    // Anchor: timeline 1s maps to context time 10s. a starts 1s later (11), b starts 1.5s later (11.5).
    const nodes = schedulePreviewAudio(ctx, created.destination as AudioDestinationNode, segments, 1 * US, 10);
    expect(nodes).toHaveLength(2);
    expect(created.sources).toHaveLength(2);
    expect(created.gains).toHaveLength(2);

    expect(created.sources[0].buffer).toBe(bufferA);
    expect(created.sources[0].playbackRate.value).toBe(2);
    expect(created.sources[0].started).toEqual([[11, 0.5, 1.5]]);
    expect(created.sources[1].buffer).toBe(bufferB);
    expect(created.sources[1].playbackRate.value).toBe(1);
    expect(created.sources[1].started).toEqual([[11.5, 0, 1.5]]);

    // Sources feed their gain node, gain starts silent and feeds the destination.
    expect(created.sources[0].connectedTo).toEqual([created.gains[0]]);
    expect(created.gains[0].gain.value).toBe(0);
    expect(created.gains[0].connectedTo).toEqual([created.destination]);
    expect(nodes.map((n) => n.clipId)).toEqual(['a', 'b']);
  });

  it('clamps negative scheduling times to zero and tolerates failing starts', () => {
    const { ctx, created } = makeFakeContext();
    // Force the first start() call to throw by overriding createBufferSource once.
    const original = ctx.createBufferSource.bind(ctx);
    let first = true;
    (ctx as unknown as { createBufferSource: typeof original }).createBufferSource = () => {
      const node = original();
      if (first) {
        first = false;
        (node as unknown as { start: () => void }).start = () => {
          throw new Error('boom');
        };
      }
      return node;
    };
    const segments = [
      { clipId: 'bad', assetId: 'v', startUs: 0, endUs: 1_000_000, offsetSec: 0, bufferDurSec: 1, playbackRate: 1, buffer: fakeBuffer(1) },
      { clipId: 'early', assetId: 'v', startUs: 0, endUs: 1_000_000, offsetSec: 0, bufferDurSec: 1, playbackRate: 1, buffer: fakeBuffer(1) },
    ];
    // Anchor timeline 5s while context time is only 0.5s -> when is -4.5, clamped to zero.
    const nodes = schedulePreviewAudio(ctx, created.destination as AudioDestinationNode, segments, 5 * US, 0.5);
    expect(nodes.map((n) => n.clipId)).toEqual(['early']);
    expect(created.sources[1].started).toEqual([[0, 0, 1]]);
    // The failed node was disconnected again.
    expect(created.sources[0].disconnected).toBe(true);
    expect(created.gains[0].disconnected).toBe(true);
  });

  it('stopPreviewAudio stops and disconnects every scheduled node and empties the array', () => {
    const { ctx, created } = makeFakeContext();
    const segments = [
      { clipId: 'a', assetId: 'v', startUs: 0, endUs: 1_000_000, offsetSec: 0, bufferDurSec: 1, playbackRate: 1, buffer: fakeBuffer(1) },
    ];
    const nodes: PreviewAudioNode[] = schedulePreviewAudio(ctx, created.destination as AudioDestinationNode, segments, 0, 1);
    stopPreviewAudio(nodes);
    expect(created.sources[0].stopped).toBe(true);
    expect(created.sources[0].disconnected).toBe(true);
    expect(created.gains[0].disconnected).toBe(true);
    expect(nodes).toEqual([]);
  });
});
