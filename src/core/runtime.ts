import { ALL_FORMATS, BlobSource, CanvasSink, Input, type InputVideoTrack } from 'mediabunny';
import type { Asset, AssetKind } from './types';
import { US, clamp } from './time';
import { renderImageContained, type AnyCanvas } from './render';
import { stretchPcm } from './wsola';
import { loadAssetFile } from './storage';
import { SequentialVideoFrameReader } from './videoFrameReader';
import type { AudioRuntimeProvider } from './audio';

let sharedAudioContext: AudioContext | null = null;

export function getSharedAudioContext(): AudioContext {
  if (!sharedAudioContext) {
    sharedAudioContext = new AudioContext({ latencyHint: 'playback' });
  }
  return sharedAudioContext;
}

export function primeAudioContext(): void {
  // Must be called from a user gesture chain when possible.
  try {
    const ctx = getSharedAudioContext();
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
  } catch {
    // AudioContext construction can fail in locked-down environments.
  }
}

interface LoadedVideoInput {
  input: Input<BlobSource>;
  track: InputVideoTrack;
}

interface ClipReaderSlot {
  clipId: string;
  width: number;
  height: number;
  reader: SequentialVideoFrameReader;
}

interface RuntimeEntry {
  filePromise?: Promise<Blob>;
  videoInputPromise?: Promise<LoadedVideoInput>;
  videoInput?: Input<BlobSource>;
  sinks: Map<string, Promise<CanvasSink>>;
  clipReaders: Map<string, ClipReaderSlot>;
  bitmapPromise?: Promise<ImageBitmap | null>;
  bitmap?: ImageBitmap | null;
  imageFrames: Map<string, AnyCanvas>;
  audioPromise?: Promise<AudioBuffer | null>;
  audioBuffer?: AudioBuffer | null;
  stretched: Map<number, Promise<AudioBuffer | null>>;
  warned: Set<string>;
}

function makeEntry(): RuntimeEntry {
  return {
    sinks: new Map(),
    clipReaders: new Map(),
    imageFrames: new Map(),
    stretched: new Map(),
    warned: new Set(),
  };
}

/**
 * Owns decoded media handles for the editor session. Source files come from OPFS (or the
 * IndexedDB fallback), video frames are decoded lazily through Mediabunny + WebCodecs.
 */
export class AssetRuntime implements AudioRuntimeProvider {
  private entries = new Map<string, RuntimeEntry>();
  private assetsLookup: () => Record<string, Asset> = () => ({});

  setAssetsLookup(lookup: () => Record<string, Asset>): void {
    this.assetsLookup = lookup;
  }

  private asset(assetId: string): Asset | undefined {
    return this.assetsLookup()[assetId];
  }

  private entry(assetId: string): RuntimeEntry {
    let entry = this.entries.get(assetId);
    if (!entry) {
      entry = makeEntry();
      this.entries.set(assetId, entry);
    }
    return entry;
  }

  registerFile(assetId: string, file: File | Blob): void {
    const entry = this.entry(assetId);
    entry.filePromise = Promise.resolve(file);
  }

  async getFile(assetId: string): Promise<Blob> {
    const entry = this.entry(assetId);
    if (!entry.filePromise) {
      entry.filePromise = loadAssetFile(assetId).then((file) => {
        if (!file) throw new Error('素材文件已丢失，请重新导入');
        return file;
      });
      entry.filePromise.catch(() => {
        entry.filePromise = undefined;
      });
    }
    return entry.filePromise;
  }

  private warnOnce(entry: RuntimeEntry, key: string, error: unknown): void {
    if (entry.warned.has(key)) return;
    entry.warned.add(key);
    console.warn('[media]', error);
  }

  private getLoadedVideoInput(assetId: string): Promise<LoadedVideoInput> {
    const entry = this.entry(assetId);
    if (!entry.videoInputPromise) {
      entry.videoInputPromise = (async () => {
        const file = await this.getFile(assetId);
        const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
        const readable = await input.canRead();
        if (!readable) throw new Error('无法读取媒体文件');
        const track = await input.getPrimaryVideoTrack();
        if (!track) throw new Error('没有可用的视频轨道');
        const canDecode = await track.canDecode();
        if (!canDecode) throw new Error('浏览器无法解码该视频轨道');
        entry.videoInput = input;
        return { input, track };
      })();
      entry.videoInputPromise.catch((error) => {
        this.warnOnce(entry, 'video-input', error);
        entry.videoInputPromise = undefined;
      });
    }
    return entry.videoInputPromise;
  }

  private getSink(assetId: string, width: number, height: number): Promise<CanvasSink> {
    const entry = this.entry(assetId);
    const key = `${width}x${height}`;
    let sinkPromise = entry.sinks.get(key);
    if (!sinkPromise) {
      sinkPromise = this.getLoadedVideoInput(assetId).then(
        ({ track }) =>
          new CanvasSink(track, {
            width,
            height,
            fit: 'contain',
            alpha: true,
            poolSize: 2,
          }),
      );
      entry.sinks.set(key, sinkPromise);
      sinkPromise.catch(() => entry.sinks.delete(key));
    }
    return sinkPromise;
  }

  async getVideoFrame(
    assetId: string,
    sourceTimeUs: number,
    width: number,
    height: number,
    clipId?: string,
  ): Promise<AnyCanvas | null> {
    const entry = this.entry(assetId);
    const asset = this.asset(assetId);
    try {
      const durationUs = asset?.durationUs ?? sourceTimeUs + US;
      const clampedUs = clamp(sourceTimeUs, 0, Math.max(0, durationUs - 1000));
      if (clipId) {
        let slot = entry.clipReaders.get(clipId);
        if (slot && (slot.width !== width || slot.height !== height)) {
          entry.clipReaders.delete(clipId);
          void slot.reader.close().catch(() => undefined);
          slot = undefined;
        }
        if (!slot) {
          const { track } = await this.getLoadedVideoInput(assetId);
          const existing = entry.clipReaders.get(clipId);
          if (existing && existing.width === width && existing.height === height) {
            slot = existing;
          } else {
            if (existing) {
              entry.clipReaders.delete(clipId);
              void existing.reader.close().catch(() => undefined);
            }
            slot = { clipId, width, height, reader: new SequentialVideoFrameReader(track, { width, height }) };
            entry.clipReaders.set(clipId, slot);
          }
        }
        return await slot.reader.getFrame(clampedUs / US);
      }
      const sink = await this.getSink(assetId, width, height);
      const wrapped = await sink.getCanvas(clampedUs / US);
      return (wrapped?.canvas as AnyCanvas | undefined) ?? null;
    } catch (error) {
      this.warnOnce(entry, 'video-frame', error);
      return null;
    }
  }

  /** Closes sequential readers for clips that were not used in the latest rendered frame. */
  releaseVideoReadersExcept(usedClipIds: ReadonlySet<string>): void {
    for (const entry of this.entries.values()) {
      for (const [clipId, slot] of entry.clipReaders) {
        if (usedClipIds.has(clipId)) continue;
        entry.clipReaders.delete(clipId);
        void slot.reader.close().catch(() => undefined);
      }
    }
  }

  private getBitmap(assetId: string): Promise<ImageBitmap | null> {
    const entry = this.entry(assetId);
    if (!entry.bitmapPromise) {
      entry.bitmapPromise = (async () => {
        const file = await this.getFile(assetId);
        const bitmap = await createImageBitmap(file);
        entry.bitmap = bitmap;
        return bitmap;
      })();
      entry.bitmapPromise.catch((error) => {
        this.warnOnce(entry, 'bitmap', error);
        entry.bitmapPromise = undefined;
      });
    }
    return entry.bitmapPromise;
  }

  async getImageFrame(assetId: string, width: number, height: number): Promise<AnyCanvas | null> {
    const entry = this.entry(assetId);
    const key = `${width}x${height}`;
    const cached = entry.imageFrames.get(key);
    if (cached) return cached;
    try {
      const bitmap = await this.getBitmap(assetId);
      if (!bitmap) return null;
      const frame = renderImageContained(bitmap, width, height);
      entry.imageFrames.set(key, frame);
      return frame;
    } catch (error) {
      this.warnOnce(entry, 'image-frame', error);
      return null;
    }
  }

  getAudioBuffer(assetId: string): Promise<AudioBuffer | null> {
    const entry = this.entry(assetId);
    if (entry.audioPromise) return entry.audioPromise;
    entry.audioPromise = (async () => {
      try {
        const file = await this.getFile(assetId);
        const data = await file.arrayBuffer();
        const buffer = await getSharedAudioContext().decodeAudioData(data);
        entry.audioBuffer = buffer;
        return buffer;
      } catch (error) {
        this.warnOnce(entry, 'audio-decode', error);
        return null;
      }
    })();
    return entry.audioPromise;
  }

  getStretchedBuffer(assetId: string, speed: number): Promise<AudioBuffer | null> {
    const entry = this.entry(assetId);
    const key = Math.round(speed * 100) / 100;
    const existing = entry.stretched.get(key);
    if (existing) return existing;
    const promise = (async () => {
      const original = await this.getAudioBuffer(assetId);
      if (!original) return null;
      try {
        const channels: Float32Array[] = [];
        for (let c = 0; c < original.numberOfChannels; c++) channels.push(original.getChannelData(c));
        const stretched = stretchPcm(channels, key, original.sampleRate);
        const ctx = getSharedAudioContext();
        const buffer = ctx.createBuffer(original.numberOfChannels, stretched[0].length, original.sampleRate);
        for (let c = 0; c < stretched.length; c++) buffer.getChannelData(c).set(stretched[c]);
        return buffer;
      } catch (error) {
        this.warnOnce(entry, 'stretch', error);
        return null;
      }
    })();
    entry.stretched.set(key, promise);
    while (entry.stretched.size > 4) {
      const oldest = entry.stretched.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      entry.stretched.delete(oldest);
    }
    return promise;
  }

  disposeAsset(assetId: string): void {
    const entry = this.entries.get(assetId);
    if (!entry) return;
    for (const slot of entry.clipReaders.values()) {
      void slot.reader.close().catch(() => undefined);
    }
    entry.clipReaders.clear();
    try {
      entry.videoInput?.dispose();
    } catch {
      // ignore
    }
    try {
      entry.bitmap?.close();
    } catch {
      // ignore
    }
    this.entries.delete(assetId);
  }

  clear(): void {
    for (const id of [...this.entries.keys()]) this.disposeAsset(id);
  }
}

export const runtime = new AssetRuntime();

export type { AssetKind };
