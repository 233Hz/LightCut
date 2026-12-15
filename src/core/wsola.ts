/**
 * WSOLA-style pitch-preserving time stretching.
 *
 * Input: planar PCM channels at any sample rate.
 * `speed > 1` shortens the signal (faster playback, same pitch); `speed < 1` lengthens it.
 * The algorithm is deterministic so preview caches and offline export produce identical audio.
 */
export function stretchPcm(channels: Float32Array[], speed: number, sampleRate: number): Float32Array[] {
  if (channels.length === 0) return channels.map((c) => c.slice());
  const inLen = channels[0].length;
  if (inLen === 0) return channels.map(() => new Float32Array(0));
  if (Math.abs(speed - 1) < 0.002) return channels.map((c) => c.slice());

  const frameSize = 2048;
  const synthHop = frameSize / 2; // 50% overlap with Hann window sums to constant 1
  const outLen = Math.max(1, Math.round(inLen / speed));
  const outChannels = channels.map(() => new Float32Array(outLen));
  const window = new Float32Array(frameSize);
  for (let i = 0; i < frameSize; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize);
  }

  // Mono guide signal for correlation.
  const mono = new Float32Array(inLen);
  const chCount = channels.length;
  for (let c = 0; c < chCount; c++) {
    const data = channels[c];
    for (let i = 0; i < inLen; i++) mono[i] += data[i] / chCount;
  }

  const analysisHop = synthHop * speed;
  const tolerance = Math.round(Math.min(0.0055 * sampleRate, 256));
  const corrLen = Math.min(256, synthHop);
  const corrStep = 4;

  let prevPos = -1;
  let prevSegment: Float32Array[] | null = null;

  const scoreAt = (targetStart: number, candStart: number): number => {
    let dot = 0;
    let energy = 0;
    let targetEnergy = 0;
    for (let i = 0; i < corrLen; i += corrStep) {
      const ti = targetStart + i;
      const ci = candStart + i;
      const a = ti >= 0 && ti < inLen ? mono[ti] : 0;
      const b = ci >= 0 && ci < inLen ? mono[ci] : 0;
      dot += a * b;
      energy += b * b;
      targetEnergy += a * a;
    }
    if (energy <= 1e-9) return 0;
    return dot / Math.sqrt(energy * Math.max(targetEnergy, 1e-9));
  };

  const frameCount = Math.ceil((outLen + frameSize) / synthHop) + 1;
  for (let k = 0; k < frameCount; k++) {
    const outStart = k * synthHop;
    if (outStart >= outLen) break;
    const nominal = Math.round(k * analysisHop);
    let chosen = nominal;

    if (prevPos >= 0) {
      const targetStart = prevPos + synthHop;
      let bestScore = -Infinity;
      for (let delta = -tolerance; delta <= tolerance; delta++) {
        const cand = nominal + delta;
        if (cand < 0 || cand + corrLen > inLen) continue;
        const score = scoreAt(targetStart, cand);
        if (score > bestScore) {
          bestScore = score;
          chosen = cand;
        }
      }
      if (!Number.isFinite(bestScore)) chosen = Math.min(Math.max(nominal, 0), Math.max(0, inLen - 1));
      // Lightweight continuation: when the search finds no good match, stay near the target.
      if (bestScore < 0.1) chosen = Math.round((nominal + targetStart) / 2);
    } else {
      chosen = Math.max(0, Math.min(nominal, Math.max(0, inLen - 1)));
    }

    prevPos = chosen;
    const segs: Float32Array[] = [];
    for (let c = 0; c < chCount; c++) {
      const data = channels[c];
      const dst = outChannels[c];
      const seg = new Float32Array(frameSize);
      for (let i = 0; i < frameSize; i++) {
        const srcIdx = chosen + i;
        const sample = srcIdx >= 0 && srcIdx < inLen ? data[srcIdx] : 0;
        seg[i] = sample * window[i];
        const outIdx = outStart + i;
        if (outIdx >= 0 && outIdx < outLen) dst[outIdx] += seg[i];
      }
      segs.push(seg);
    }
    prevSegment = segs;
    void prevSegment;
  }
  // Guard against tiny overshoot from accumulated rounding.
  for (const dst of outChannels) {
    for (let i = 0; i < outLen; i++) {
      if (dst[i] > 1.2) dst[i] = 1.2;
      else if (dst[i] < -1.2) dst[i] = -1.2;
    }
  }
  return outChannels;
}
