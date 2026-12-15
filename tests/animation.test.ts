import { describe, expect, it } from 'vitest';
import {
  applyEasing,
  rescaleKeyframes,
  sampleKeyframes,
  sampleProp,
  sortKeys,
  splitKeyframes,
  upsertKeyframe,
} from '../src/core/animation';
import type { Keyframe } from '../src/core/types';
import { US } from '../src/core/time';
import { makeClip } from './helpers';

function kf(timeSec: number, value: number, easing: Keyframe['easing'] = 'linear', id = `k_${timeSec}`): Keyframe {
  return { id, timeUs: Math.round(timeSec * US), value, easing };
}

describe('applyEasing', () => {
  it('implements linear, cubic in/out, in-out and hold', () => {
    expect(applyEasing(0.5, 'linear')).toBeCloseTo(0.5, 6);
    expect(applyEasing(0.5, 'easeIn')).toBeCloseTo(0.125, 6);
    expect(applyEasing(0.5, 'easeOut')).toBeCloseTo(0.875, 6);
    expect(applyEasing(0.25, 'easeInOut')).toBeCloseTo(0.0625, 6);
    expect(applyEasing(0.5, 'easeInOut')).toBeCloseTo(0.5, 6);
    expect(applyEasing(0.75, 'easeInOut')).toBeCloseTo(0.9375, 6);
    expect(applyEasing(0.999, 'hold')).toBe(0);
    expect(applyEasing(1, 'hold')).toBe(1);
  });

  it('clamps input outside 0..1 and pins endpoints', () => {
    for (const easing of ['linear', 'easeIn', 'easeOut', 'easeInOut', 'hold'] as const) {
      expect(applyEasing(0, easing)).toBe(0);
      expect(applyEasing(1, easing)).toBe(1);
      expect(applyEasing(-5, easing)).toBe(0);
      expect(applyEasing(5, easing)).toBe(1);
    }
  });
});

describe('sampleKeyframes', () => {
  it('returns NaN for missing or empty tracks', () => {
    expect(sampleKeyframes(undefined, 0)).toBeNaN();
    expect(sampleKeyframes([], 0)).toBeNaN();
  });

  it('interpolates piecewise with the easing of the key starting each segment', () => {
    const keys = [kf(0, 0, 'linear'), kf(1, 100, 'easeIn'), kf(2, 200, 'linear')];
    expect(sampleKeyframes(keys, 0)).toBe(0);
    expect(sampleKeyframes(keys, 0.5 * US)).toBeCloseTo(50, 4);
    expect(sampleKeyframes(keys, 1 * US)).toBe(100);
    expect(sampleKeyframes(keys, 1.5 * US)).toBeCloseTo(112.5, 4);
    expect(sampleKeyframes(keys, 2 * US)).toBe(200);
  });

  it('clamps to the first and last keyframe values outside the keyed range', () => {
    const keys = [kf(1, 10, 'easeIn'), kf(3, 30, 'easeOut')];
    expect(sampleKeyframes(keys, -5 * US)).toBe(10);
    expect(sampleKeyframes(keys, 0)).toBe(10);
    expect(sampleKeyframes(keys, 3 * US)).toBe(30);
    expect(sampleKeyframes(keys, 50 * US)).toBe(30);
  });

  it('holds the previous value for hold segments and jumps on the next key', () => {
    const keys = [kf(0, 10, 'hold'), kf(1, 20, 'linear'), kf(2, 40, 'linear')];
    expect(sampleKeyframes(keys, 0)).toBe(10);
    expect(sampleKeyframes(keys, 0.5 * US)).toBe(10);
    expect(sampleKeyframes(keys, 0.999 * US)).toBe(10);
    expect(sampleKeyframes(keys, 1 * US)).toBe(20);
    expect(sampleKeyframes(keys, 1.5 * US)).toBe(30);
  });

  it('never produces NaN for coincident keys', () => {
    const keys = [kf(1, 5, 'linear', 'a'), kf(1, 9, 'linear', 'b'), kf(2, 20)];
    // At the exact timestamp the first coincident key wins; right after it the later one applies.
    expect(sampleKeyframes(keys, 1 * US)).toBe(5);
    expect(sampleKeyframes(keys, 1 * US + 10)).toBeCloseTo(9, 3);
    expect(sampleKeyframes(keys, 1.5 * US)).toBeCloseTo(14.5, 5);
  });
});

describe('upsertKeyframe', () => {
  it('creates sorted keyframes and respects easing', () => {
    const clip = makeClip('c', 0, 4);
    upsertKeyframe(clip, 'scale', 2 * US, 1.5, 'easeInOut');
    upsertKeyframe(clip, 'scale', 0.5 * US, 0.8);
    const keys = clip.keyframes.scale!;
    expect(keys.map((k) => k.timeUs)).toEqual([500_000, 2_000_000]);
    expect(keys[0].easing).toBe('linear');
    expect(keys[1].easing).toBe('easeInOut');
    expect(keys[1].value).toBe(1.5);
  });

  it('updates an existing key within 500us instead of adding a duplicate', () => {
    const clip = makeClip('c', 0, 4);
    upsertKeyframe(clip, 'opacity', 1 * US, 0.2);
    upsertKeyframe(clip, 'opacity', 1 * US + 400, 0.9, 'hold');
    expect(clip.keyframes.opacity).toHaveLength(1);
    expect(clip.keyframes.opacity![0].value).toBe(0.9);
    expect(clip.keyframes.opacity![0].timeUs).toBe(1_000_400);
  });

  it('clamps key time into the clip duration', () => {
    const clip = makeClip('c', 0, 4);
    upsertKeyframe(clip, 'x', -US, 10);
    upsertKeyframe(clip, 'x', 99 * US, 20);
    expect(clip.keyframes.x!.map((k) => k.timeUs)).toEqual([0, 4_000_000]);
  });

  it('is isolated per property', () => {
    const clip = makeClip('c', 0, 4);
    upsertKeyframe(clip, 'scale', 1 * US, 1.2);
    expect(clip.keyframes.scale).toHaveLength(1);
    expect(clip.keyframes.opacity).toBeUndefined();
  });
});

describe('rescaleKeyframes', () => {
  it('scales key times proportionally when speed changes the duration', () => {
    const clip = makeClip('c', 0, 4, {
      keyframes: {
        scale: [kf(0, 1), kf(1, 1.5), kf(3, 2)],
        x: [kf(2, 100)],
      },
    });
    rescaleKeyframes(clip, 4 * US, 2 * US);
    expect(clip.keyframes.scale!.map((k) => k.timeUs)).toEqual([0, 500_000, 1_500_000]);
    expect(clip.keyframes.scale!.map((k) => k.value)).toEqual([1, 1.5, 2]);
    expect(clip.keyframes.x!.map((k) => k.timeUs)).toEqual([1_000_000]);
    for (const key of clip.keyframes.scale!) expect(key.timeUs).toBeLessThanOrEqual(2 * US);
  });

  it('leaves keys intact for a zero duration source', () => {
    const clip = makeClip('c', 0, 4, { keyframes: { scale: [kf(1, 2)] } });
    rescaleKeyframes(clip, 0, 2 * US);
    expect(clip.keyframes.scale![0].timeUs).toBe(1 * US);
  });
});

describe('splitKeyframes', () => {
  it('moves keys after the cut to clip-local time and inserts a continuity key', () => {
    const clip = makeClip('c', 0, 4, {
      keyframes: { scale: [kf(0, 0, 'linear'), kf(2, 100, 'linear'), kf(3.5, 200)] },
    });
    const second = splitKeyframes(clip, 1 * US);
    expect(second.scale!.map((k) => k.timeUs)).toEqual([0, 1_000_000, 2_500_000]);
    expect(second.scale!.map((k) => k.value)).toEqual([50, 100, 200]);
    // Boundary value equals the curve sampled at the cut, so there is no visual jump.
    expect(sampleKeyframes(second.scale, 0)).toBe(50);
  });

  it('does not duplicate a key that lies exactly on the cut', () => {
    const clip = makeClip('c', 0, 4, {
      keyframes: { opacity: [kf(0, 1, 'linear'), kf(2, 0, 'linear')] },
    });
    const second = splitKeyframes(clip, 2 * US);
    expect(second.opacity!.map((k) => k.timeUs)).toEqual([0]);
    expect(second.opacity![0].value).toBe(0);
    expect(sampleKeyframes(second.opacity, 500_000)).toBe(0);
  });

  it('preserves the prior easing at the boundary, including hold', () => {
    const clip = makeClip('c', 0, 4, {
      keyframes: { opacity: [kf(0, 0.2, 'hold'), kf(2, 1, 'linear')] },
    });
    const second = splitKeyframes(clip, 1 * US);
    expect(second.opacity!.map((k) => [k.timeUs, k.value, k.easing])).toEqual([
      [0, 0.2, 'hold'],
      [1_000_000, 1, 'linear'],
    ]);
  });

  it('omits properties whose keys all lie before the cut', () => {
    const clip = makeClip('c', 0, 4, { keyframes: { x: [kf(0, 1), kf(0.5, 2, 'hold')] } });
    const second = splitKeyframes(clip, 2 * US);
    expect(second.x).toBeUndefined();
  });
});

describe('sampleProp / sortKeys', () => {
  it('falls back to the static prop when no keyframes exist', () => {
    const clip = makeClip('c', 0, 4, {
      props: { x: 0, y: 0, scale: 1.25, rotation: 0, opacity: 1, volume: 1, brightness: 1, contrast: 1, saturation: 1 },
    });
    expect(sampleProp(clip, 'scale', 2 * US)).toBe(1.25);
    expect(sampleProp(clip, 'rotation', 99 * US)).toBe(0);
  });

  it('uses the sampled curve when keyframes exist', () => {
    const clip = makeClip('c', 0, 4, {
      props: { x: 0, y: 0, scale: 5, rotation: 0, opacity: 1, volume: 1, brightness: 1, contrast: 1, saturation: 1 },
      keyframes: { scale: [kf(0, 1), kf(2, 3)] },
    });
    expect(sampleProp(clip, 'scale', 1 * US)).toBeCloseTo(2, 6);
    expect(sampleProp(clip, 'scale', 4 * US)).toBe(3);
  });

  it('sorts keyframes by time without mutating the input', () => {
    const input = [kf(2, 2), kf(0, 0), kf(1, 1)];
    const sorted = sortKeys(input);
    expect(sorted.map((k) => k.timeUs)).toEqual([0, 1 * US, 2 * US]);
    expect(input[0].timeUs).toBe(2 * US);
  });
});
