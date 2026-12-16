import {
  ALL_FORMATS,
  AudioSample,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  type InputVideoTrack,
} from 'mediabunny';
import type { Asset, ExportOptions, Project } from '../core/types';
import type { ExportTiming } from '../engine/exportTiming';
import { US } from '../core/time';
import { getProjectDuration } from '../core/project';
import {
  createRenderScratch,
  renderComposition,
  renderImageContained,
  type AnyCanvas,
  type RenderSource,
  type RenderScratch,
} from '../core/render';
import {
  SequentialVideoFrameReader,
  type SequentialVideoFrameReaderStats,
} from '../core/videoFrameReader';
import {
  getAudioBitrate,
  getExportSize,
  getVideoBitrate,
} from '../engine/exportConfig';

export interface ExportAudioMix {
  sampleRate: number;
  length: number;
  left: Float32Array;
  right: Float32Array;
}

export interface ExportStartMessage {
  type: 'start';
  project: Project;
  assets: Asset[];
  files: Record<string, File>;
  options: ExportOptions;
  audio: ExportAudioMix | null;
}

export type ExportWorkerIn = ExportStartMessage;

export type ExportWorkerOut =
  | { type: 'progress'; progress: number; stage: string; timing?: ExportTiming }
  | { type: 'done'; buffer: ArrayBuffer; mimeType: string; timing?: ExportTiming }
  | { type: 'error'; message: string; timing?: ExportTiming };

const scope = self as unknown as {
  postMessage(message: ExportWorkerOut, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ExportWorkerIn>) => void) | null;
};

const AUDIO_CHUNK_FRAMES = 48_000; // one second per sample
const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

interface VideoEntry {
  input: Input<BlobSource>;
  track: InputVideoTrack;
}

interface ClipReaderSlot {
  reader: SequentialVideoFrameReader;
  assetId: string;
}

async function runExport(message: ExportStartMessage): Promise<void> {
  const { project, assets, files, options, audio } = message;
  const durationUs = getProjectDuration(project);
  if (durationUs <= 0) throw new Error('时间线为空，没有可导出的内容');

  const fps = options.fps;
  const { width, height } = getExportSize(project, options.resolution);
  const assetById = new Map<string, Asset>();
  for (const asset of assets) assetById.set(asset.id, asset);

  const workerStart = now();
  let audioEncodeMs = 0;
  let videoDecodeWaitMs = 0;
  let frameRequests = 0;
  const videoDecodeByAssetMs: Record<string, number> = {};
  let renderMs = 0;
  let videoEncodeMs = 0;
  let finalizeMs = 0;
  let outputFrames = 0;

  // ---- Resources / cleanup ------------------------------------------------
  const inputs: Input<BlobSource>[] = [];
  const videoEntries = new Map<string, Promise<VideoEntry>>();
  const bitmapEntries = new Map<string, Promise<ImageBitmap>>();
  const bitmaps = new Map<string, ImageBitmap>();
  const imageFrames = new Map<string, AnyCanvas>();
  const readers = new Map<string, ClipReaderSlot>();
  const usedClipKeys = new Set<string>();
  const closedStats = { decodedFrames: 0, iteratorRestarts: 0, randomFetches: 0 };
  const MAX_IMAGE_CACHE = 5;

  const accumulateStats = (stats: SequentialVideoFrameReaderStats) => {
    closedStats.decodedFrames += stats.decodedFrames;
    closedStats.iteratorRestarts += stats.iteratorRestarts;
    closedStats.randomFetches += stats.randomFetches;
  };

  const collectReaderStats = () => {
    let decodedFrames = closedStats.decodedFrames;
    let iteratorRestarts = closedStats.iteratorRestarts;
    let randomFetches = closedStats.randomFetches;
    for (const slot of readers.values()) {
      const stats = slot.reader.stats;
      decodedFrames += stats.decodedFrames;
      iteratorRestarts += stats.iteratorRestarts;
      randomFetches += stats.randomFetches;
    }
    return { decodedFrames, iteratorRestarts, randomFetches };
  };

  const timingSnapshot = (): ExportTiming => {
    const readerStats = collectReaderStats();
    return {
      totalWorkerMs: now() - workerStart,
      audioEncodeMs,
      videoDecodeWaitMs,
      videoDecodeByAssetMs: { ...videoDecodeByAssetMs },
      videoFrameRequests: frameRequests,
      videoDecodedFrames: readerStats.decodedFrames,
      videoIteratorRestarts: readerStats.iteratorRestarts,
      videoRandomFetches: readerStats.randomFetches,
      renderMs,
      videoEncodeMs,
      finalizeMs,
      outputFrames,
      blitMs: 0,
    };
  };

  const progress = (value: number, stage: string) =>
    scope.postMessage({
      type: 'progress',
      progress: Math.max(0, Math.min(1, value)),
      stage,
      timing: timingSnapshot(),
    });

  const releaseUnusedReaders = async (used: Set<string>): Promise<void> => {
    if (readers.size === 0) {
      used.clear();
      return;
    }
    const closing: Promise<void>[] = [];
    for (const [key, slot] of readers) {
      if (used.has(key)) continue;
      readers.delete(key);
      accumulateStats(slot.reader.stats);
      closing.push(slot.reader.close().catch(() => undefined));
    }
    used.clear();
    if (closing.length > 0) await Promise.all(closing);
  };

  const disposeResources = async (): Promise<void> => {
    const closing: Promise<void>[] = [];
    for (const slot of readers.values()) {
      accumulateStats(slot.reader.stats);
      closing.push(slot.reader.close().catch(() => undefined));
    }
    readers.clear();
    if (closing.length > 0) await Promise.all(closing);
    for (const input of inputs) {
      try {
        input.dispose();
      } catch {
        // ignore
      }
    }
    inputs.length = 0;
    for (const bitmap of bitmaps.values()) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
    }
    bitmaps.clear();
    imageFrames.clear();
  };

  progress(0.05, '准备导出…');

  try {
    // ---- Output & encoders ------------------------------------------------
    const scratch: RenderScratch = createRenderScratch(width, height);
    const frameCanvas = scratch.frame as OffscreenCanvas;

    const target = new BufferTarget();
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target,
    });

    const videoBitrate = getVideoBitrate(width, height, fps, options.quality);
    const videoSource = new CanvasSource(frameCanvas, {
      codec: 'avc',
      quality: new Quality({ bitrate: videoBitrate, bitrateMode: 'variable' }),
      keyFrameInterval: 2,
      latencyMode: 'quality',
    });
    output.addVideoTrack(videoSource, { frameRate: fps });

    const hasAudio = Boolean(audio && audio.length > 0);
    let audioSource: AudioSampleSource | null = null;
    if (hasAudio && audio) {
      audioSource = new AudioSampleSource({
        codec: 'aac',
        quality: new Quality({ bitrate: getAudioBitrate(options.quality) }),
      });
      output.addAudioTrack(audioSource, { bitrate: getAudioBitrate(options.quality) });
    }

    // ---- Media decoding ----------------------------------------------------
    const getVideoEntry = (assetId: string): Promise<VideoEntry> => {
      let entry = videoEntries.get(assetId);
      if (!entry) {
        entry = (async () => {
          const file = files[assetId];
          if (!file) throw new Error(`缺少素材文件：${assetById.get(assetId)?.name ?? assetId}`);
          const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
          try {
            const readable = await input.canRead();
            if (!readable) throw new Error(`无法读取素材：${assetById.get(assetId)?.name ?? assetId}`);
            const track = await input.getPrimaryVideoTrack();
            if (!track) throw new Error(`素材缺少视频轨道：${assetById.get(assetId)?.name ?? assetId}`);
            inputs.push(input);
            return { input, track };
          } catch (error) {
            try {
              input.dispose();
            } catch {
              // ignore
            }
            throw error;
          }
        })();
        videoEntries.set(assetId, entry);
      }
      return entry;
    };

    const getBitmap = (assetId: string): Promise<ImageBitmap> => {
      let entry = bitmapEntries.get(assetId);
      if (!entry) {
        entry = (async () => {
          const file = files[assetId];
          if (!file) throw new Error(`缺少素材文件：${assetById.get(assetId)?.name ?? assetId}`);
          const bitmap = await createImageBitmap(file);
          bitmaps.set(assetId, bitmap);
          return bitmap;
        })();
        bitmapEntries.set(assetId, entry);
      }
      return entry;
    };

    const source: RenderSource = {
      getVideoFrame: async (assetId, sourceTimeUs, clipId) => {
        const key = clipId ?? `asset:${assetId}`;
        usedClipKeys.add(key);
        const waitStart = now();
        try {
          const entry = await getVideoEntry(assetId);
          const asset = assetById.get(assetId);
          const maxUs = Math.max(0, (asset?.durationUs ?? sourceTimeUs + US) - 1000);
          const timeSec = Math.min(Math.max(0, sourceTimeUs), maxUs) / US;

          let slot = readers.get(key);
          if (!slot || slot.assetId !== assetId) {
            if (slot) {
              readers.delete(key);
              accumulateStats(slot.reader.stats);
              await slot.reader.close().catch(() => undefined);
            }
            slot = {
              reader: new SequentialVideoFrameReader(entry.track, { width, height }),
              assetId,
            };
            readers.set(key, slot);
          }
          frameRequests++;
          return await slot.reader.getFrame(timeSec);
        } finally {
          const elapsed = now() - waitStart;
          videoDecodeWaitMs += elapsed;
          videoDecodeByAssetMs[assetId] = (videoDecodeByAssetMs[assetId] ?? 0) + elapsed;
        }
      },
      getImageFrame: async (assetId) => {
        const cached = imageFrames.get(assetId);
        if (cached) return cached;
        const bitmap = await getBitmap(assetId);
        const frame = renderImageContained(bitmap, width, height);
        if (imageFrames.size >= MAX_IMAGE_CACHE) {
          const oldest = imageFrames.keys().next().value;
          if (oldest !== undefined && oldest !== assetId) imageFrames.delete(oldest);
        }
        imageFrames.set(assetId, frame);
        return frame;
      },
    };

    await output.start();

    // ---- Audio track -------------------------------------------------------
    if (audioSource && audio) {
      progress(0.055, '编码音频轨道…');
      const audioStart = now();
      const { sampleRate, length, left, right } = audio;
      for (let offset = 0; offset < length; offset += AUDIO_CHUNK_FRAMES) {
        const frames = Math.min(AUDIO_CHUNK_FRAMES, length - offset);
        const data = new Float32Array(frames * 2);
        data.set(left.subarray(offset, offset + frames), 0);
        data.set(right.subarray(offset, offset + frames), frames);
        const sample = new AudioSample({
          format: 'f32-planar',
          sampleRate,
          numberOfFrames: frames,
          numberOfChannels: 2,
          timestamp: offset / sampleRate,
          data,
        });
        await audioSource.add(sample);
        sample.close();
      }
      audioEncodeMs = now() - audioStart;
    }

    // ---- Video frames ------------------------------------------------------
    const totalFrames = Math.max(1, Math.round((durationUs / US) * fps));
    const frameDuration = 1 / fps;
    let lastPercent = -1;

    for (let frame = 0; frame < totalFrames; frame++) {
      const timestamp = frame * frameDuration;
      const timelineUs = Math.min(durationUs, Math.round(timestamp * US));
      const renderStart = now();
      await renderComposition(scratch.frameCtx, project, timelineUs, source, scratch);
      renderMs += now() - renderStart;
      await releaseUnusedReaders(usedClipKeys);
      const encodeStart = now();
      await videoSource.add(timestamp, frameDuration);
      videoEncodeMs += now() - encodeStart;
      outputFrames++;

      const percent = Math.floor(((frame + 1) / totalFrames) * 100);
      if (percent !== lastPercent && (percent % 2 === 0 || frame === totalFrames - 1)) {
        lastPercent = percent;
        progress(0.06 + 0.89 * ((frame + 1) / totalFrames), '渲染并编码画面');
      }
    }

    progress(0.96, '封装 MP4 文件…');
    const finalizeStart = now();
    await output.finalize();
    finalizeMs = now() - finalizeStart;
    const buffer = target.buffer;
    if (!buffer) throw new Error('导出失败：未能生成视频文件');
    const finalTiming = timingSnapshot();
    scope.postMessage({ type: 'progress', progress: 1, stage: '导出完成', timing: finalTiming });
    scope.postMessage({ type: 'done', buffer, mimeType: 'video/mp4', timing: finalTiming }, [buffer]);
  } finally {
    await disposeResources();
  }
}

scope.onmessage = (event: MessageEvent<ExportStartMessage>) => {
  const message = event.data;
  if (!message || message.type !== 'start') return;
  runExport(message).catch((error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    console.error('[export worker]', error);
    scope.postMessage({ type: 'error', message: text || '导出失败' });
  });
};
