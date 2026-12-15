import { describe, expect, it } from 'vitest';
import { stretchPcm } from '../src/core/wsola';

function sine(freqHz: number, seconds: number, sampleRate: number, amplitude = 1): Float32Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  return out;
}

function rms(data: Float32Array, from = 0, to = data.length): number {
  let sum = 0;
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(data.length, Math.ceil(to));
  if (end <= start) return 0;
  for (let i = start; i < end; i++) sum += data[i] * data[i];
  return Math.sqrt(sum / (end - start));
}

/** Estimates frequency from positive-going zero crossings inside a middle window. */
function estimateFrequency(data: Float32Array, sampleRate: number): number {
  const start = Math.floor(data.length * 0.25);
  const end = Math.floor(data.length * 0.75);
  let crossings = 0;
  for (let i = start + 1; i < end; i++) {
    if (data[i - 1] <= 0 && data[i] > 0) crossings++;
  }
  const seconds = (end - start) / sampleRate;
  return crossings / seconds;
}

describe('stretchPcm', () => {
  const SR = 48000;

  it('returns an independent copy at 1x', () => {
    const input = sine(440, 0.2, SR);
    const [out] = stretchPcm([input], 1, SR);
    expect(out).not.toBe(input);
    expect(out.length).toBe(input.length);
    expect(out.every((v, i) => v === input[i])).toBe(true);
    // A speed within the tolerance also counts as 1x.
    const [nearOne] = stretchPcm([input], 1.001, SR);
    expect(nearOne.length).toBe(input.length);
  });

  it('changes duration inversely to speed', () => {
    const input = sine(330, 1, SR);
    expect(stretchPcm([input], 2, SR)[0].length).toBe(24000);
    expect(stretchPcm([input], 0.5, SR)[0].length).toBe(96000);
    expect(stretchPcm([input], 4, SR)[0].length).toBe(12000);
    expect(stretchPcm([input], 0.25, SR)[0].length).toBe(192000);
    // Arbitrary multipliers round to the nearest sample.
    expect(stretchPcm([input], 1.5, SR)[0].length).toBe(Math.round(48000 / 1.5));
    expect(stretchPcm([input], 1.33, SR)[0].length).toBe(Math.round(48000 / 1.33));
  });

  it('preserves the pitch of a tone while speeding it up or slowing it down', () => {
    const input = sine(440, 1, SR);
    const faster = stretchPcm([input], 2, SR)[0];
    const slower = stretchPcm([input], 0.75, SR)[0];
    const fFast = estimateFrequency(faster, SR);
    const fSlow = estimateFrequency(slower, SR);
    expect(fFast).toBeGreaterThan(410);
    expect(fFast).toBeLessThan(470);
    expect(fSlow).toBeGreaterThan(410);
    expect(fSlow).toBeLessThan(470);
    void SR;
  });

  it('keeps energy roughly constant in the interior for a steady tone', () => {
    const input = sine(440, 1, SR);
    const reference = rms(input, input.length * 0.25, input.length * 0.75);
    for (const speed of [0.5, 0.75, 1.5, 2, 4]) {
      const out = stretchPcm([input], speed, SR)[0];
      const interior = rms(out, out.length * 0.25, out.length * 0.75);
      expect(Number.isFinite(interior)).toBe(true);
      // Overlap-add of aligned frames reconstructs the amplitude; even in the worst
      // phase-mismatch case the interior still carries a healthy amount of energy.
      expect(interior).toBeGreaterThan(reference * 0.35);
      expect(interior).toBeLessThanOrEqual(reference * 1.1);
      for (const sample of out) expect(Math.abs(sample)).toBeLessThanOrEqual(1.2000001);
    }
  });

  it('keeps silence silent and never introduces NaN or Infinity', () => {
    const silent = new Float32Array(SR);
    for (const speed of [0.5, 2, 4]) {
      const out = stretchPcm([silent], speed, SR)[0];
      expect(out.length).toBe(Math.round(SR / speed));
      expect(rms(out)).toBeLessThan(1e-6);
      for (const sample of out) expect(Number.isFinite(sample)).toBe(true);
    }
    const tone = stretchPcm([sine(220, 0.3, SR)], 1.7, SR)[0];
    for (const sample of tone) expect(Number.isFinite(sample)).toBe(true);
  });

  it('handles stereo channels independently and keeps channel alignment', () => {
    // Left carries 440 Hz, right carries 880 Hz.
    const left = sine(440, 0.5, SR);
    const right = sine(880, 0.5, SR);
    const [outL, outR] = stretchPcm([left, right], 2, SR);
    expect(outL.length).toBe(12000);
    expect(outR.length).toBe(12000);
    // Each channel must keep its own frequency (no cross-talk in analysis).
    const fL = estimateFrequency(outL, SR);
    const fR = estimateFrequency(outR, SR);
    expect(fL).toBeGreaterThan(400);
    expect(fL).toBeLessThan(480);
    expect(fR).toBeGreaterThan(800);
    expect(fR).toBeLessThan(960);
    // The stereo image is not collapsed: right channel carries most of its energy uncorrelated.
    let dot = 0;
    for (let i = 0; i < outL.length; i++) dot += outL[i] * outR[i];
    expect(Math.abs(dot) / outL.length).toBeLessThan(0.3);
  });

  it('is deterministic across repeated calls', () => {
    const input = sine(300, 0.4, SR);
    const a = stretchPcm([input], 1.5, SR)[0];
    const b = stretchPcm([input], 1.5, SR)[0];
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });

  it('handles empty and very short inputs', () => {
    expect(stretchPcm([], 2, SR)).toEqual([]);
    expect(stretchPcm([new Float32Array(0)], 2, SR)[0].length).toBe(0);
    const tiny = new Float32Array([0.5, -0.5, 0.25]);
    const out = stretchPcm([tiny], 2, SR)[0];
    expect(out.length).toBe(2);
    expect(Array.from(out).every(Number.isFinite)).toBe(true);
  });
});
