import { CanvasSink, type InputVideoTrack, type WrappedCanvas } from 'mediabunny';
import type { AnyCanvas } from './render';

export interface SequentialVideoFrameReaderOptions {
  width: number;
  height: number;
  /**
   * When a request jumps more than this many seconds ahead of the next sequential frame,
   * restart the iterator at the requested time (seek) instead of decoding every frame in between.
   * Per-output-frame source time advances stay well below this for normal playback/export speeds.
   */
  maxForwardSeekSec?: number;
}

export interface SequentialVideoFrameReaderStats {
  requests: number;
  /** Frames pulled from the sequential iterator (includes the one-frame lookahead). */
  decodedFrames: number;
  iteratorRestarts: number;
  randomFetches: number;
}

const TIME_EPSILON = 1e-9;

/**
 * Sequential video frame reader for a single clip.
 *
 * Uses CanvasSink.canvases() so the decoder is created once and kept alive, decoding each source
 * frame at most once as long as requested timestamps move forward. Reuses the current frame when
 * multiple output frames map to the same source frame (slow motion / higher output fps), and falls
 * back to random-access getCanvas() when a backwards seek or decoding error occurs.
 */
export class SequentialVideoFrameReader {
  private readonly sink: CanvasSink;
  private readonly maxForwardSeekSec: number;
  private iterator: AsyncGenerator<WrappedCanvas, void, unknown> | null = null;
  private current: WrappedCanvas | null = null;
  private lookahead: WrappedCanvas | null = null;
  private lookaheadReady = false;
  private exhausted = false;
  private started = false;
  private fallback = false;
  private closed = false;

  private requestCount = 0;
  private decodedCount = 0;
  private restartCount = 0;
  private randomFetchCount = 0;

  constructor(track: InputVideoTrack, options: SequentialVideoFrameReaderOptions) {
    this.sink = new CanvasSink(track, {
      width: options.width,
      height: options.height,
      fit: 'contain',
      // Preview uses alpha: true; keep the export path pixel-identical for transparent video/letterboxing.
      alpha: true,
      poolSize: 2,
    });
    this.maxForwardSeekSec = options.maxForwardSeekSec ?? 0.5;
  }

  get stats(): SequentialVideoFrameReaderStats {
    return {
      requests: this.requestCount,
      decodedFrames: this.decodedCount,
      iteratorRestarts: this.restartCount,
      randomFetches: this.randomFetchCount,
    };
  }

  async getFrame(timeSec: number): Promise<AnyCanvas | null> {
    this.requestCount++;
    if (this.closed) throw new Error('Video frame reader is closed');
    if (this.fallback) return this.randomGet(timeSec);
    try {
      return await this.sequentialGet(timeSec);
    } catch (error) {
      console.warn('[video] sequential decode failed; falling back to random access', error);
      this.fallback = true;
      await this.closeIterator();
      return this.randomGet(timeSec);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.closeIterator();
  }

  private async randomGet(timeSec: number): Promise<AnyCanvas | null> {
    this.randomFetchCount++;
    const wrapped = await this.sink.getCanvas(timeSec);
    if (wrapped) return wrapped.canvas as AnyCanvas;
    const fromStart = await this.sink.getCanvas(0);
    return fromStart ? (fromStart.canvas as AnyCanvas) : null;
  }

  private async sequentialGet(timeSec: number): Promise<AnyCanvas | null> {
    if (!this.iterator) await this.startAt(timeSec);
    if (!this.current) return null;

    // Request moved before the currently held frame: restart from the requested timestamp.
    if (timeSec < this.current.timestamp - TIME_EPSILON) {
      await this.startAt(timeSec);
      if (!this.current) return null;
      if (timeSec < this.current.timestamp - TIME_EPSILON) return null;
    }

    await this.fillLookahead();

    // Large forward jump (seek): restart at the target instead of decoding every skipped frame.
    if (this.lookahead && timeSec - this.lookahead.timestamp > this.maxForwardSeekSec) {
      await this.startAt(timeSec);
      if (!this.current) return null;
      if (timeSec < this.current.timestamp - TIME_EPSILON) return null;
      await this.fillLookahead();
    }

    // Advance until the next source frame starts after the requested time.
    while (this.lookahead && this.lookahead.timestamp <= timeSec + TIME_EPSILON) {
      this.current = this.lookahead;
      this.lookahead = null;
      this.lookaheadReady = false;
      await this.fillLookahead();
    }

    return this.current ? (this.current.canvas as AnyCanvas) : null;
  }

  private async startAt(timeSec: number): Promise<void> {
    await this.closeIterator();
    if (this.started) this.restartCount++;
    this.started = true;
    const iterator = this.sink.canvases(timeSec);
    this.iterator = iterator;
    const first = await iterator.next();
    if (first.done) {
      this.exhausted = true;
      this.lookaheadReady = true;
      return;
    }
    this.current = first.value;
    this.decodedCount++;
  }

  private async fillLookahead(): Promise<void> {
    if (this.lookaheadReady) return;
    const iterator = this.iterator;
    if (!iterator) {
      this.exhausted = true;
      this.lookaheadReady = true;
      return;
    }
    const next = await iterator.next();
    if (next.done) {
      this.exhausted = true;
      this.lookahead = null;
    } else {
      this.lookahead = next.value;
      this.decodedCount++;
    }
    this.lookaheadReady = true;
  }

  private async closeIterator(): Promise<void> {
    const iterator = this.iterator;
    this.iterator = null;
    this.current = null;
    this.lookahead = null;
    this.lookaheadReady = false;
    this.exhausted = false;
    if (!iterator) return;
    try {
      await iterator.return(undefined);
    } catch {
      // Iterator may already be terminated by an input disposal or decoder error.
    }
  }
}
