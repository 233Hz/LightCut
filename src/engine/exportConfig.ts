import type { Clip, ExportOptions, ExportQuality, ExportResolution, Project } from '../core/types';

export const EXPORT_QUALITIES: { value: ExportQuality; label: string; hint: string; bppf: number; audioKbps: number }[] = [
  { value: 'standard', label: '标准', hint: '体积更小，适合分享', bppf: 0.085, audioKbps: 128 },
  { value: 'high', label: '高清', hint: '画质与体积均衡', bppf: 0.145, audioKbps: 192 },
  { value: 'ultra', label: '超清', hint: '更高码率，保留细节', bppf: 0.22, audioKbps: 256 },
];

export const EXPORT_RESOLUTIONS: { value: ExportResolution; label: string; hint: string }[] = [
  { value: '720p', label: '720P', hint: '轻量导出' },
  { value: '1080p', label: '1080P', hint: '全高清' },
];

export const EXPORT_FPS: { value: 30 | 60; label: string; hint: string }[] = [
  { value: 30, label: '30 fps', hint: '流畅' },
  { value: 60, label: '60 fps', hint: '更顺滑' },
];

function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

/** Output pixel size. The resolution preset describes the short side of the frame. */
export function getExportSize(
  project: Pick<Project, 'width' | 'height'>,
  resolution: ExportResolution,
): { width: number; height: number } {
  const shortSide = resolution === '1080p' ? 1080 : 720;
  const sourceShort = Math.max(1, Math.min(project.width, project.height));
  const scale = shortSide / sourceShort;
  return {
    width: even(project.width * scale),
    height: even(project.height * scale),
  };
}

export function getQualityConfig(quality: ExportQuality) {
  return EXPORT_QUALITIES.find((q) => q.value === quality) ?? EXPORT_QUALITIES[1];
}

export function getVideoBitrate(width: number, height: number, fps: number, quality: ExportQuality): number {
  const cfg = getQualityConfig(quality);
  const raw = width * height * fps * cfg.bppf;
  return Math.round(Math.max(1_500_000, raw) / 50_000) * 50_000;
}

export function getAudioBitrate(quality: ExportQuality): number {
  return getQualityConfig(quality).audioKbps * 1000;
}

export function estimateExportBytes(
  project: Pick<Project, 'width' | 'height'>,
  durationUs: number,
  options: Pick<ExportOptions, 'resolution' | 'fps' | 'quality'>,
  hasAudio: boolean,
): number {
  const { width, height } = getExportSize(project, options.resolution);
  const video = getVideoBitrate(width, height, options.fps, options.quality);
  const audio = hasAudio ? getAudioBitrate(options.quality) : 0;
  return Math.round(((video + audio) * (durationUs / 1_000_000)) / 8);
}

export function defaultExportFileName(projectName: string): string {
  const base = projectName.trim().replace(/\.mp4$/i, '') || 'LightCut 导出';
  return `${base}.mp4`;
}

/** Display name for a clip (first line for text clips), used in export UI and default file names. */
export function exportClipLabel(clip: Pick<Clip, 'kind' | 'name' | 'text'>): string {
  if (clip.kind === 'text') {
    const firstLine = (clip.text ?? '').split('\n')[0].trim();
    return firstLine || '文字';
  }
  return clip.name || '片段';
}
