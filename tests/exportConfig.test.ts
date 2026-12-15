import { describe, expect, it } from 'vitest';
import {
  EXPORT_FPS,
  EXPORT_QUALITIES,
  EXPORT_RESOLUTIONS,
  defaultExportFileName,
  estimateExportBytes,
  getAudioBitrate,
  getExportSize,
  getQualityConfig,
  getVideoBitrate,
} from '../src/engine/exportConfig';
import { US } from '../src/core/time';

describe('export presets', () => {
  it('exposes 720p/1080p, 30/60 fps and three quality tiers', () => {
    expect(EXPORT_RESOLUTIONS.map((r) => r.value)).toEqual(['720p', '1080p']);
    expect(EXPORT_FPS.map((f) => f.value)).toEqual([30, 60]);
    expect(EXPORT_QUALITIES.map((q) => q.value)).toEqual(['standard', 'high', 'ultra']);
    expect(getQualityConfig('standard').bppf).toBe(0.085);
    expect(getQualityConfig('high').bppf).toBe(0.145);
    expect(getQualityConfig('ultra').bppf).toBe(0.22);
    expect(getQualityConfig('unknown' as never).value).toBe('high');
  });
});

describe('getExportSize', () => {
  it('fits the short side to 720 / 1080 and keeps the aspect ratio', () => {
    const landscape = { width: 1920, height: 1080 };
    expect(getExportSize(landscape, '1080p')).toEqual({ width: 1920, height: 1080 });
    expect(getExportSize(landscape, '720p')).toEqual({ width: 1280, height: 720 });

    const portrait = { width: 1080, height: 1920 };
    expect(getExportSize(portrait, '1080p')).toEqual({ width: 1080, height: 1920 });
    expect(getExportSize(portrait, '720p')).toEqual({ width: 720, height: 1280 });

    expect(getExportSize({ width: 1080, height: 1080 }, '720p')).toEqual({ width: 720, height: 720 });
    expect(getExportSize({ width: 1080, height: 1080 }, '1080p')).toEqual({ width: 1080, height: 1080 });
    expect(getExportSize({ width: 1080, height: 1350 }, '720p')).toEqual({ width: 720, height: 900 });
    expect(getExportSize({ width: 1080, height: 1350 }, '1080p')).toEqual({ width: 1080, height: 1350 });
  });

  it('always returns even dimensions regardless of odd project sizes', () => {
    const odd = { width: 1919, height: 1079 };
    for (const res of ['720p', '1080p'] as const) {
      const size = getExportSize(odd, res);
      expect(size.width % 2).toBe(0);
      expect(size.height % 2).toBe(0);
      expect(Math.min(size.width, size.height)).toBe(res === '1080p' ? 1080 : 720);
    }
    const tiny = getExportSize({ width: 1, height: 1 }, '720p');
    expect(tiny.width % 2).toBe(0);
    expect(tiny.height % 2).toBe(0);
  });
});

describe('bitrate and size estimation', () => {
  it('computes video bitrate from pixels, fps and bits-per-pixel-per-frame, rounded to 50 kbps', () => {
    // 1280*720*30*0.085 = 2,350,800 -> 2,350,000
    expect(getVideoBitrate(1280, 720, 30, 'standard')).toBe(2_350_000);
    // 1280*720*30*0.145 = 4,008,960 -> 4,000,000
    expect(getVideoBitrate(1280, 720, 30, 'high')).toBe(4_000_000);
    // 1280*720*30*0.22 = 6,082,560 -> 6,100,000
    expect(getVideoBitrate(1280, 720, 30, 'ultra')).toBe(6_100_000);
    // 1920*1080*30*0.085 = 5,287,680 -> 5,300,000
    expect(getVideoBitrate(1920, 1080, 30, 'standard')).toBe(5_300_000);
    // 1080p 60 fps is roughly double the 30 fps rate.
    expect(getVideoBitrate(1920, 1080, 60, 'standard')).toBe(10_600_000);
    for (const bitrate of [getVideoBitrate(1280, 720, 30, 'standard'), getVideoBitrate(1920, 1080, 60, 'ultra')]) {
      expect(bitrate % 50_000).toBe(0);
      expect(bitrate).toBeGreaterThanOrEqual(1_500_000);
    }
  });

  it('maps audio bitrates to quality tiers', () => {
    expect(getAudioBitrate('standard')).toBe(128_000);
    expect(getAudioBitrate('high')).toBe(192_000);
    expect(getAudioBitrate('ultra')).toBe(256_000);
  });

  it('estimateExportBytes combines video and optional audio over the timeline duration', () => {
    const project = { width: 1920, height: 1080 };
    const tenSeconds = 10 * US;
    // 1920x1080 30fps standard: video 5.3 Mbps + audio 128 kbps over 10s.
    expect(estimateExportBytes(project, tenSeconds, { resolution: '1080p', fps: 30, quality: 'standard' }, true)).toBe(
      6_785_000,
    );
    expect(estimateExportBytes(project, tenSeconds, { resolution: '1080p', fps: 30, quality: 'standard' }, false)).toBe(
      6_625_000,
    );
    // 720p 60fps high: video 8.0 Mbps + audio 192 kbps over 5s.
    // 1280*720*60*0.145 = 8,017,920 -> 8,000,000; (8,000,000 + 192,000) * 5 / 8 = 5,120,000
    expect(
      estimateExportBytes(project, 5 * US, { resolution: '720p', fps: 60, quality: 'high' }, true),
    ).toBe(5_120_000);
    expect(estimateExportBytes(project, 0, { resolution: '720p', fps: 30, quality: 'ultra' }, true)).toBe(0);
  });

  it('defaultExportFileName keeps the project name, strips .mp4 and falls back for blank names', () => {
    expect(defaultExportFileName('我的项目')).toBe('我的项目.mp4');
    expect(defaultExportFileName('clip.mp4')).toBe('clip.mp4');
    expect(defaultExportFileName('clip.MP4')).toBe('clip.mp4');
    expect(defaultExportFileName(' 旅行 ')).toBe('旅行.mp4');
    expect(defaultExportFileName('   ')).toBe('LightCut 导出.mp4');
  });
});
