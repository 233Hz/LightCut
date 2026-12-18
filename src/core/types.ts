export type AssetKind = 'video' | 'audio' | 'image';

/** User-created folder inside the media library. */
export interface MediaFolder {
  id: string;
  name: string;
  createdAt: number;
}

export interface Asset {
  id: string;
  name: string;
  kind: AssetKind;
  mimeType: string;
  size: number;
  /** Intrinsic source duration in microseconds. Images use 0. */
  durationUs: number;
  width: number;
  height: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Whether the browser can decode the primary video/audio stream. */
  decodable: boolean;
  hasAudioTrack: boolean;
  thumbnail?: string;
  /** Thumbnail generator revision; older assets are regenerated from local bytes on load. */
  thumbVersion?: number;
  waveform?: number[];
  warning?: string;
  createdAt: number;
  /** Media library folder; undefined means unfiled. */
  folderId?: string;
}

export type TrackKind = 'video' | 'overlay' | 'text' | 'audio';
export type ClipKind = 'video' | 'image' | 'audio' | 'text';

export type Easing = 'linear' | 'easeIn' | 'easeOut' | 'easeInOut' | 'hold';

export interface Keyframe {
  id: string;
  /** Clip-local output time in microseconds, 0..clip.durationUs. */
  timeUs: number;
  value: number;
  /** Easing of the segment starting at this keyframe. */
  easing: Easing;
}

export const ANIMATABLE_PROPS = [
  'x',
  'y',
  'scale',
  'rotation',
  'opacity',
  'volume',
  'brightness',
  'contrast',
  'saturation',
] as const;

export type AnimatableProp = (typeof ANIMATABLE_PROPS)[number];

export type PropValues = Record<AnimatableProp, number>;
export type KeyframeTracks = Partial<Record<AnimatableProp, Keyframe[]>>;

export type FontFamilyKey = 'sans' | 'serif' | 'mono' | 'round';

export interface TextStyle {
  fontSize: number;
  fontWeight: number;
  color: string;
  strokeColor: string;
  strokeWidth: number;
  background: string;
  fontFamily: FontFamilyKey;
  align: 'left' | 'center' | 'right';
}

export interface Clip {
  id: string;
  kind: ClipKind;
  name: string;
  trackId: string;
  /** Undefined only for text clips. */
  assetId?: string;
  startUs: number;
  /** Output duration on the timeline. */
  durationUs: number;
  /** Source in-point in microseconds. */
  inUs: number;
  /** Speed multiplier (output time runs 1x, source time advances by `speed`). */
  speed: number;
  preservePitch: boolean;
  props: PropValues;
  keyframes: KeyframeTracks;
  fadeInUs: number;
  fadeOutUs: number;
  text?: string;
  textStyle?: TextStyle;
}

export interface Track {
  id: string;
  kind: TrackKind;
  name: string;
  muted: boolean;
  hidden: boolean;
  clips: Clip[];
}

export type TransitionType =
  | 'dissolve'
  | 'dipBlack'
  | 'dipWhite'
  | 'wipeLeft'
  | 'wipeRight'
  | 'slideLeft'
  | 'slideRight';

export interface Transition {
  id: string;
  fromClipId: string;
  toClipId: string;
  type: TransitionType;
  durationUs: number;
}

export interface Project {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  /** Display order: overlay/text tracks on top, main video, then audio. */
  tracks: Track[];
  transitions: Transition[];
  createdAt: number;
  updatedAt: number;
}

export type AspectKey = '16:9' | '9:16' | '1:1' | '4:5';

export interface AspectPreset {
  key: AspectKey;
  label: string;
  width: number;
  height: number;
}

export const ASPECT_PRESETS: AspectPreset[] = [
  { key: '16:9', label: '横屏 16:9', width: 1920, height: 1080 },
  { key: '9:16', label: '竖屏 9:16', width: 1080, height: 1920 },
  { key: '1:1', label: '方形 1:1', width: 1080, height: 1080 },
  { key: '4:5', label: '竖版 4:5', width: 1080, height: 1350 },
];

export type ExportResolution = '720p' | '1080p';
export type ExportQuality = 'standard' | 'high' | 'ultra';

export interface ExportOptions {
  resolution: ExportResolution;
  fps: 30 | 60;
  quality: ExportQuality;
  fileName: string;
}

export interface ExportSettings extends ExportOptions {}

export const DEFAULT_PROPS: PropValues = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  opacity: 1,
  volume: 1,
  brightness: 1,
  contrast: 1,
  saturation: 1,
};

export const DEFAULT_TEXT_STYLE: TextStyle = {
  fontSize: 88,
  fontWeight: 700,
  color: '#ffffff',
  strokeColor: '#000000',
  strokeWidth: 0,
  background: 'transparent',
  fontFamily: 'sans',
  align: 'center',
};

export const TRANSITION_LABELS: Record<TransitionType, string> = {
  dissolve: '叠化',
  dipBlack: '闪黑',
  dipWhite: '闪白',
  wipeLeft: '从左划入',
  wipeRight: '从右划入',
  slideLeft: '向左推拉',
  slideRight: '向右推拉',
};

export function isTransitionCrossfade(type: TransitionType): boolean {
  return type === 'dissolve' || type === 'wipeLeft' || type === 'wipeRight' || type === 'slideLeft' || type === 'slideRight';
}
