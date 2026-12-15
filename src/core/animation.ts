import type { AnimatableProp, Clip, Easing, Keyframe, KeyframeTracks } from './types';
import { clamp } from './time';

export function uid(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${random}`;
}

export function applyEasing(t: number, easing: Easing): number {
  const x = clamp(t, 0, 1);
  switch (easing) {
    case 'linear':
      return x;
    case 'easeIn':
      return x * x * x;
    case 'easeOut': {
      const inv = 1 - x;
      return 1 - inv * inv * inv;
    }
    case 'easeInOut':
      return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    case 'hold':
      return x >= 1 ? 1 : 0;
    default:
      return x;
  }
}

/** Samples a sorted keyframe list. Returns NaN when the list is empty. */
export function sampleKeyframes(keys: Keyframe[] | undefined, timeUs: number): number {
  if (!keys || keys.length === 0) return Number.NaN;
  if (timeUs <= keys[0].timeUs) return keys[0].value;
  const last = keys[keys.length - 1];
  if (timeUs >= last.timeUs) return last.value;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (timeUs >= a.timeUs && timeUs <= b.timeUs) {
      const span = b.timeUs - a.timeUs;
      if (span <= 0) return b.value;
      const raw = (timeUs - a.timeUs) / span;
      return a.value + (b.value - a.value) * applyEasing(raw, a.easing);
    }
  }
  return last.value;
}

export function sampleProp(clip: Clip, prop: AnimatableProp, localTimeUs: number): number {
  const keys = clip.keyframes[prop];
  if (keys && keys.length > 0) {
    const value = sampleKeyframes(keys, localTimeUs);
    if (Number.isFinite(value)) return value;
  }
  return clip.props[prop];
}

export function sortKeys(keys: Keyframe[]): Keyframe[] {
  return [...keys].sort((a, b) => a.timeUs - b.timeUs);
}

/** Inserts or updates a keyframe at (almost) the same time. Mutates the clip copy. */
export function upsertKeyframe(
  clip: Clip,
  prop: AnimatableProp,
  timeUs: number,
  value: number,
  easing: Easing = 'linear',
): void {
  const time = Math.round(clamp(timeUs, 0, clip.durationUs));
  const keys = clip.keyframes[prop] ? [...clip.keyframes[prop]!] : [];
  const existingIndex = keys.findIndex((k) => Math.abs(k.timeUs - time) <= 500);
  if (existingIndex >= 0) {
    keys[existingIndex] = { ...keys[existingIndex], value, timeUs: time };
  } else {
    keys.push({ id: uid('kf'), timeUs: time, value, easing });
  }
  clip.keyframes[prop] = sortKeys(keys);
}

export function rescaleKeyframes(clip: Clip, fromDurationUs: number, toDurationUs: number): void {
  if (fromDurationUs <= 0) return;
  const ratio = toDurationUs / fromDurationUs;
  const next: KeyframeTracks = {};
  for (const prop of Object.keys(clip.keyframes) as AnimatableProp[]) {
    const keys = clip.keyframes[prop];
    if (!keys) continue;
    next[prop] = keys.map((k) => ({
      ...k,
      timeUs: Math.round(clamp(k.timeUs * ratio, 0, toDurationUs)),
    }));
  }
  clip.keyframes = next;
}

export function splitKeyframes(clip: Clip, cutLocalUs: number): KeyframeTracks {
  const next: KeyframeTracks = {};
  for (const prop of Object.keys(clip.keyframes) as AnimatableProp[]) {
    const keys = clip.keyframes[prop];
    if (!keys) continue;
    const moved = keys
      .filter((k) => k.timeUs >= cutLocalUs)
      .map((k) => ({ ...k, timeUs: Math.round(k.timeUs - cutLocalUs) }));
    if (moved.length > 0) {
      next[prop] = moved;
      // Keep continuity when the curve had already started before the cut.
      const prior = keys.filter((k) => k.timeUs < cutLocalUs);
      if (prior.length > 0) {
        const value = sampleKeyframes(keys, cutLocalUs);
        if (Number.isFinite(value) && moved[0].timeUs > 0) {
          next[prop] = sortKeys([
            { id: uid('kf'), timeUs: 0, value, easing: prior[prior.length - 1].easing },
            ...moved,
          ]);
        }
      }
    }
  }
  return next;
}
