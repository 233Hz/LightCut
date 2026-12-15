import {
  DEFAULT_PROPS,
  type Asset,
  type Clip,
  type Project,
} from '../src/core/types';
import { createProject } from '../src/core/project';
import { US } from '../src/core/time';

const baseAsset: Asset = {
  id: 'asset-video',
  name: 'video.mp4',
  kind: 'video',
  mimeType: 'video/mp4',
  size: 1_000_000,
  durationUs: 10 * US,
  width: 1920,
  height: 1080,
  hasVideo: true,
  hasAudio: true,
  decodable: true,
  hasAudioTrack: true,
  createdAt: 0,
};

export function makeVideoAsset(over: Partial<Asset> = {}): Asset {
  return { ...baseAsset, ...over };
}

export function makeAudioAsset(over: Partial<Asset> = {}): Asset {
  return {
    ...baseAsset,
    id: 'asset-audio',
    name: 'audio.mp3',
    kind: 'audio',
    mimeType: 'audio/mpeg',
    width: 0,
    height: 0,
    hasVideo: false,
    ...over,
  };
}

export function makeImageAsset(over: Partial<Asset> = {}): Asset {
  return {
    ...baseAsset,
    id: 'asset-image',
    name: 'image.png',
    kind: 'image',
    mimeType: 'image/png',
    durationUs: 0,
    width: 1280,
    height: 720,
    hasVideo: true,
    hasAudio: false,
    hasAudioTrack: false,
    ...over,
  };
}

export function makeClip(id: string, startSec: number, durSec: number, over: Partial<Clip> = {}): Clip {
  return {
    id,
    kind: 'video',
    name: id,
    trackId: '',
    assetId: 'asset-video',
    startUs: Math.round(startSec * US),
    durationUs: Math.round(durSec * US),
    inUs: 0,
    speed: 1,
    preservePitch: true,
    props: { ...DEFAULT_PROPS },
    keyframes: {},
    fadeInUs: 0,
    fadeOutUs: 0,
    ...over,
  };
}

/** Builds a project with manually placed clips on the main video / audio track. */
export function withClips(videoClips: Clip[] = [], audioClips: Clip[] = []): Project {
  const project = createProject();
  const video = project.tracks.find((t) => t.kind === 'video')!;
  const audio = project.tracks.find((t) => t.kind === 'audio')!;
  for (const clip of videoClips) {
    clip.trackId = video.id;
    video.clips.push(clip);
  }
  for (const clip of audioClips) {
    clip.trackId = audio.id;
    audio.clips.push(clip);
  }
  return project;
}

export function secs(us: number): number {
  return us / US;
}
