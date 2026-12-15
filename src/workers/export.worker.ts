import {
  ALL_FORMATS,
  AudioSample,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  CanvasSink,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
} from 'mediabunny';
import type { Asset, ExportOptions, Project } from '../core/types';
import { US } from '../core/time';
import { getProjectDuration } from '../core/project';
import {
  createRenderScratch,
  get2d,
  renderComposition,
  renderImageContained,
  type AnyCanvas,
  type RenderSource,
  type RenderScratch,
} from '../core/render';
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
  | { type: 'progress'; progress: number; stage: string }
  | { type: 'done'; buffer: ArrayBuffer; mimeType: string }
  | { type: 'error'; message: string };

const scope = self as unknown as {
  postMessage(message: ExportWorkerOut, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ExportWorkerIn>) => void) | null;
};

const AUDIO_CHUNK_FRAMES = 48_000; // one second per sample

interface VideoEntry {
  input: Input<BlobSource>;
  sink: CanvasSink;
}

async function runExport(message: ExportStartMessage): Promise<void> {
  const { project, assets, files, options, audio } = message;
  const durationUs = getProjectDuration(project);
  if (durationUs <= 0) throw new Error('时间线为空，没有可导出的内容');

  const fps = options.fps;
  const { width, height } = getExportSize(project, options.resolution);
  const assetById = new Map<string, Asset>();
  for (const asset of assets) assetById.set(asset.id, asset);

  const progress = (value: number, stage: string) =>
    scope.postMessage({ type: 'progress', progress: Math.max(0, Math.min(1, value)), stage });

  progress(0.01, '准备导出…');

  // ---- Output & encoders -------------------------------------------------
  const canvas = new OffscreenCanvas(width, height);
  const canvasCtx = get2d(canvas);
  const scratch: RenderScratch = createRenderScratch(width, height);

  const target = new BufferTarget();
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target,
  });

  const videoBitrate = getVideoBitrate(width, height, fps, options.quality);
  const videoSource = new CanvasSource(canvas, {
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
  const videoEntries = new Map<string, Promise<VideoEntry>>();
  const bitmapEntries = new Map<string, Promise<ImageBitmap>>();
  const imageFrames = new Map<string, AnyCanvas>();
  const MAX_IMAGE_CACHE = 5;

  const getVideoEntry = (assetId: string): Promise<VideoEntry> => {
    let entry = videoEntries.get(assetId);
    if (!entry) {
      entry = (async () => {
        const file = files[assetId];
        if (!file) throw new Error(`缺少素材文件：${assetById.get(assetId)?.name ?? assetId}`);
        const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
        const readable = await input.canRead();
        if (!readable) throw new Error(`无法读取素材：${assetById.get(assetId)?.name ?? assetId}`);
        const track = await input.getPrimaryVideoTrack();
        if (!track) throw new Error(`素材缺少视频轨道：${assetById.get(assetId)?.name ?? assetId}`);
        const sink = new CanvasSink(track, {
          width,
          height,
          fit: 'contain',
          alpha: true,
        });
        return { input, sink };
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
        return createImageBitmap(file);
      })();
      bitmapEntries.set(assetId, entry);
    }
    return entry;
  };

  const source: RenderSource = {
    getVideoFrame: async (assetId, sourceTimeUs) => {
      const entry = await getVideoEntry(assetId);
      const asset = assetById.get(assetId);
      const maxUs = Math.max(0, (asset?.durationUs ?? sourceTimeUs + US) - 1000);
      const timeSec = Math.min(Math.max(0, sourceTimeUs), maxUs) / US;
      let wrapped = await entry.sink.getCanvas(timeSec);
      if (!wrapped) wrapped = await entry.sink.getCanvas(0);
      return wrapped ? (wrapped.canvas as AnyCanvas) : null;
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
    progress(0.03, '编码音频轨道…');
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
  }

  // ---- Video frames ------------------------------------------------------
  const totalFrames = Math.max(1, Math.round((durationUs / US) * fps));
  const frameDuration = 1 / fps;
  let lastPercent = -1;

  for (let frame = 0; frame < totalFrames; frame++) {
    const timestamp = frame * frameDuration;
    const timelineUs = Math.min(durationUs, Math.round(timestamp * US));
    await renderComposition(scratch.frameCtx, project, timelineUs, source, scratch);
    canvasCtx.setTransform(1, 0, 0, 1, 0, 0);
    canvasCtx.globalAlpha = 1;
    canvasCtx.filter = 'none';
    canvasCtx.fillStyle = '#000000';
    canvasCtx.fillRect(0, 0, width, height);
    canvasCtx.drawImage(scratch.frame as CanvasImageSource, 0, 0, width, height);
    await videoSource.add(timestamp, frameDuration);

    const percent = Math.floor(((frame + 1) / totalFrames) * 100);
    if (percent !== lastPercent && (percent % 2 === 0 || frame === totalFrames - 1)) {
      lastPercent = percent;
      progress(0.05 + 0.9 * ((frame + 1) / totalFrames), '渲染并编码画面');
    }
  }

  progress(0.96, '封装 MP4 文件…');
  await output.finalize();
  const buffer = target.buffer;
  if (!buffer) throw new Error('导出失败：未能生成视频文件');
  progress(1, '导出完成');
  scope.postMessage({ type: 'done', buffer, mimeType: 'video/mp4' }, [buffer]);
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
