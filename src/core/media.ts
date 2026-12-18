import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny';
import type { Asset, AssetKind } from './types';
import { US, secToUs } from './time';
import { uid } from './animation';
import { renderImageContained } from './render';

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

/** Bump when thumbnail geometry/encoding changes so persisted assets get regenerated. */
export const THUMB_VERSION = 2;

const THUMB_W = 384;
const THUMB_H = 216;

function thumbCanvas(image: ImageBitmap, width = THUMB_W, height = THUMB_H): string {
  const doc = document.createElement('canvas');
  doc.width = width;
  doc.height = height;
  const ctx = doc.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = '#111317';
  ctx.fillRect(0, 0, width, height);
  // Cover-crop into the 16:9 thumbnail box so no letterbox bars get baked into the image.
  const scale = Math.max(width / Math.max(1, image.width), height / Math.max(1, image.height));
  const dw = image.width * scale;
  const dh = image.height * scale;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, (width - dw) / 2, (height - dh) / 2, dw, dh);
  return doc.toDataURL('image/jpeg', 0.84);
}

function inferKind(file: File): AssetKind | null {
  if (file.type.startsWith('image/') || IMAGE_EXT.test(file.name)) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  return null;
}

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT.test(file.name);
}

async function probeImage(file: File, id: string): Promise<Asset> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`无法读取图片「${file.name}」`);
  }
  try {
    const thumbnail = thumbCanvas(bitmap);
    return {
      id,
      name: file.name,
      kind: 'image',
      mimeType: file.type || 'image/*',
      size: file.size,
      durationUs: 0,
      width: bitmap.width,
      height: bitmap.height,
      hasVideo: true,
      hasAudio: false,
      decodable: true,
      hasAudioTrack: false,
      thumbnail,
      thumbVersion: THUMB_VERSION,
      createdAt: Date.now(),
    };
  } finally {
    bitmap.close();
  }
}

/**
 * Reads metadata, capability flags and a thumbnail directly from a local file.
 * Uses Mediabunny + WebCodecs capability probes; never uploads anything.
 */
export async function probeFile(file: File): Promise<Asset> {
  const id = uid('asset');
  if (isImageFile(file)) return probeImage(file, id);

  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    let readable = false;
    try {
      readable = await input.canRead();
    } catch {
      readable = false;
    }
    if (!readable) throw new Error(`不支持的文件格式：「${file.name}」`);

    const videoTrack = await input.getPrimaryVideoTrack().catch(() => null);
    const audioTrack = await input.getPrimaryAudioTrack().catch(() => null);
    const videoDecodable = videoTrack ? await videoTrack.canDecode().catch(() => false) : false;
    const audioDecodable = audioTrack ? await audioTrack.canDecode().catch(() => false) : false;
    if (!videoDecodable && !audioDecodable) {
      throw new Error(`当前浏览器无法解码「${file.name}」中的音视频编码`);
    }

    let durationSec: number | null = null;
    try {
      durationSec = await input.computeDuration();
    } catch {
      try {
        durationSec = await input.getDurationFromMetadata();
      } catch {
        durationSec = null;
      }
    }
    if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
      throw new Error(`无法读取「${file.name}」的时长信息`);
    }
    const durationUs = Math.max(1000, secToUs(durationSec));

    let kind: AssetKind;
    let width = 0;
    let height = 0;
    let hasVideo = false;
    let hasAudioTrack = false;
    let warning: string | undefined;

    if (videoTrack && videoDecodable) {
      kind = 'video';
      hasVideo = true;
      width = await videoTrack.getDisplayWidth().catch(() => 0);
      height = await videoTrack.getDisplayHeight().catch(() => 0);
      hasAudioTrack = Boolean(audioTrack && audioDecodable);
      if (audioTrack && !audioDecodable) warning = '音频编码不受支持，将仅使用画面';
    } else if (audioTrack && audioDecodable) {
      kind = 'audio';
      hasAudioTrack = true;
      if (videoTrack) warning = '视频编码不受支持，已仅导入音频';
    } else {
      throw new Error(`当前浏览器无法解码「${file.name}」`);
    }

    let thumbnail: string | undefined;
    if (videoTrack && videoDecodable) {
      try {
        const sink = new CanvasSink(videoTrack, {
          width: THUMB_W,
          height: THUMB_H,
          fit: 'cover',
          alpha: false,
        });
        const ts = Math.min(0.25, Math.max(0, durationSec * 0.1));
        let wrapped = await sink.getCanvas(ts);
        if (!wrapped) wrapped = await sink.getCanvas(0);
        if (wrapped) {
          const canvas = wrapped.canvas as HTMLCanvasElement;
          if (typeof canvas.toDataURL === 'function') {
            thumbnail = canvas.toDataURL('image/jpeg', 0.82);
          }
        }
      } catch {
        // Thumbnail is optional; metadata stays valid.
      }
    }

    return {
      id,
      name: file.name,
      kind,
      mimeType: file.type || (kind === 'audio' ? 'audio/*' : 'video/*'),
      size: file.size,
      durationUs,
      width,
      height,
      hasVideo,
      hasAudio: hasAudioTrack,
      decodable: true,
      hasAudioTrack,
      thumbnail,
      thumbVersion: THUMB_VERSION,
      warning,
      createdAt: Date.now(),
    };
  } finally {
    try {
      input.dispose();
    } catch {
      // ignore
    }
  }
}

/**
 * Rebuilds a 16:9 cover-cropped thumbnail from the stored local file.
 * Used to migrate assets imported by older builds that baked letterbox bars into thumbnails.
 */
export async function regenerateThumbnail(file: Blob, kind: AssetKind, durationUs: number): Promise<string | undefined> {
  if (kind === 'image') {
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(file);
      return thumbCanvas(bitmap);
    } catch {
      return undefined;
    } finally {
      bitmap?.close();
    }
  }
  if (kind !== 'video') return undefined;
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const videoTrack = await input.getPrimaryVideoTrack().catch(() => null);
    if (!videoTrack) return undefined;
    const decodable = await videoTrack.canDecode().catch(() => false);
    if (!decodable) return undefined;
    const sink = new CanvasSink(videoTrack, { width: THUMB_W, height: THUMB_H, fit: 'cover', alpha: false });
    const durationSec = durationUs > 0 ? durationUs / US : 0;
    const ts = Math.min(0.25, Math.max(0, durationSec * 0.1));
    let wrapped = await sink.getCanvas(ts);
    if (!wrapped) wrapped = await sink.getCanvas(0);
    if (!wrapped) return undefined;
    const canvas = wrapped.canvas as HTMLCanvasElement;
    if (typeof canvas.toDataURL !== 'function') return undefined;
    return canvas.toDataURL('image/jpeg', 0.82);
  } catch {
    return undefined;
  } finally {
    try {
      input.dispose();
    } catch {
      // ignore
    }
  }
}

export function extractWaveform(buffer: AudioBuffer, buckets = 360): number[] {
  const channelCount = Math.min(2, buffer.numberOfChannels);
  const length = buffer.length;
  if (length === 0 || channelCount === 0) return [];
  const data: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) data.push(buffer.getChannelData(c));
  const peaks = new Float32Array(buckets);
  const step = length / buckets;
  let globalPeak = 0;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(length, Math.floor((b + 1) * step));
    let peak = 0;
    for (let i = start; i < end; i++) {
      for (let c = 0; c < channelCount; c++) {
        const v = Math.abs(data[c][i]);
        if (v > peak) peak = v;
      }
    }
    peaks[b] = peak;
    if (peak > globalPeak) globalPeak = peak;
  }
  const norm = globalPeak > 0.0001 ? globalPeak : 1;
  const out: number[] = [];
  for (let b = 0; b < buckets; b++) {
    const value = Math.min(1, peaks[b] / norm);
    out.push(Math.round(Math.pow(value, 0.72) * 100) / 100);
  }
  return out;
}

export const MEDIA_US = US;
export { inferKind, isImageFile };
