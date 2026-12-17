import {
  isTransitionCrossfade,
  type Clip,
  type FontFamilyKey,
  type Project,
  type TextStyle,
} from './types';
import { clamp } from './time';
import {
  buildTransitionIndex,
  clipFadeFactor,
  clipSourceTimeUs,
  getTrackVisualState,
  transitionEnvelope,
  visualTrackOrder,
  type TransitionIndex,
  type VisualTrackState,
} from './scene';
import { sampleProp } from './animation';

export type C2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

export interface RenderSource {
  getVideoFrame(assetId: string, sourceTimeUs: number, clipId?: string): Promise<AnyCanvas | null>;
  getImageFrame(assetId: string): Promise<AnyCanvas | null>;
}

export interface RenderScratch {
  width: number;
  height: number;
  /** Offscreen frame buffer that receives the composed frame before an atomic blit. */
  frame: AnyCanvas;
  frameCtx: C2D;
  /** Reusable buffer for layers that must be composited with extra blending. */
  layer: AnyCanvas;
  layerCtx: C2D;
  textCache: Map<string, AnyCanvas>;
}

const FONT_STACKS: Record<FontFamilyKey, string> = {
  sans: 'system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif',
  serif: 'Georgia, "Songti SC", "SimSun", "Noto Serif SC", serif',
  mono: 'ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace',
  round: '"Trebuchet MS", "PingFang SC", "Microsoft YaHei", sans-serif',
};

const MAX_TEXT_CACHE = 48;

export function createCanvasElement(width: number, height: number): AnyCanvas {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

export function get2d(canvas: AnyCanvas): C2D {
  const ctx = canvas.getContext('2d', { alpha: true }) as C2D | null;
  if (!ctx) throw new Error('Canvas 2D context is unavailable');
  return ctx;
}

export function createRenderScratch(width: number, height: number): RenderScratch {
  const frame = createCanvasElement(width, height);
  const layer = createCanvasElement(width, height);
  return {
    width: Math.round(width),
    height: Math.round(height),
    frame,
    frameCtx: get2d(frame),
    layer,
    layerCtx: get2d(layer),
    textCache: new Map(),
  };
}

/** Renders an image or bitmap centered inside a transparent full-frame canvas using "contain". */
export function renderImageContained(image: ImageBitmap, width: number, height: number): AnyCanvas {
  const canvas = createCanvasElement(width, height);
  const ctx = get2d(canvas);
  const iw = Math.max(1, image.width || 1);
  const ih = Math.max(1, image.height || 1);
  const fit = Math.min(width / iw, height / ih);
  const dw = iw * fit;
  const dh = ih * fit;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, (width - dw) / 2, (height - dh) / 2, dw, dh);
  return canvas;
}

function wrapParagraph(ctx: C2D, paragraph: string, maxWidth: number): string[] {
  if (paragraph.length === 0) return [''];
  const tokens = paragraph.match(/[A-Za-z0-9'’\-]+|\s+|[\s\S]/gu) ?? [];
  const lines: string[] = [];
  let line = '';
  const pushLine = () => {
    lines.push(line.trimEnd());
    line = '';
  };
  for (const token of tokens) {
    const isSpace = /^\s+$/.test(token);
    if (line.length === 0 && isSpace) continue;
    const candidate = line + token;
    if (ctx.measureText(candidate).width <= maxWidth || line.length === 0) {
      if (ctx.measureText(candidate).width > maxWidth && line.length === 0) {
        // A single very long token: break it by grapheme-ish characters.
        let chunk = '';
        for (const ch of token) {
          if (chunk && ctx.measureText(chunk + ch).width > maxWidth) {
            lines.push(chunk);
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        line = chunk;
      } else {
        line = candidate;
      }
    } else {
      pushLine();
      if (!isSpace) line = token;
    }
  }
  if (line.length > 0 || lines.length === 0) lines.push(line.trimEnd());
  return lines;
}

function buildTextCanvas(
  clip: Clip,
  width: number,
  height: number,
  scale: number,
): AnyCanvas {
  const style: TextStyle = {
    fontSize: 88,
    fontWeight: 700,
    color: '#ffffff',
    strokeColor: '#000000',
    strokeWidth: 0,
    background: 'transparent',
    fontFamily: 'sans',
    align: 'center',
    ...clip.textStyle,
  };
  const canvas = createCanvasElement(width, height);
  const ctx = get2d(canvas);
  const fontPx = Math.max(1, style.fontSize * scale);
  ctx.font = `${style.fontWeight} ${fontPx}px ${FONT_STACKS[style.fontFamily] ?? FONT_STACKS.sans}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = style.align;
  ctx.lineJoin = 'round';
  const maxWidth = width * 0.84;
  const paragraphs = (clip.text ?? '').split('\n');
  const lines: string[] = [];
  for (const paragraph of paragraphs) lines.push(...wrapParagraph(ctx, paragraph, maxWidth));
  if (lines.length === 0) lines.push('');
  const lineHeight = fontPx * 1.28;
  const blockHeight = lines.length * lineHeight;
  const widest = Math.max(1, ...lines.map((line) => ctx.measureText(line).width));
  const centerX = width / 2;
  const centerY = height / 2;
  const top = centerY - blockHeight / 2;

  if (style.background && style.background !== 'transparent' && style.background !== 'none') {
    const padX = fontPx * 0.32;
    const padY = fontPx * 0.16;
    ctx.save();
    ctx.fillStyle = style.background;
    const bx = centerX - widest / 2 - padX;
    const by = top - padY;
    const bw = widest + padX * 2;
    const bh = blockHeight + padY * 2;
    const radius = Math.min(fontPx * 0.22, bw / 2, bh / 2);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, by, bw, bh, radius);
    else ctx.rect(bx, by, bw, bh);
    ctx.fill();
    ctx.restore();
  }

  const textX = style.align === 'left' ? centerX - widest / 2 : style.align === 'right' ? centerX + widest / 2 : centerX;
  for (let i = 0; i < lines.length; i++) {
    const y = top + lineHeight * i + lineHeight / 2;
    if (style.strokeWidth > 0) {
      ctx.save();
      ctx.lineWidth = style.strokeWidth * scale;
      ctx.strokeStyle = style.strokeColor;
      ctx.strokeText(lines[i], textX, y);
      ctx.restore();
    }
    ctx.fillStyle = style.color;
    ctx.fillText(lines[i], textX, y);
  }
  return canvas;
}

function getTextSource(scratch: RenderScratch, clip: Clip, scale: number): AnyCanvas {
  const s = clip.textStyle;
  const key = JSON.stringify([
    clip.text,
    s?.fontSize,
    s?.fontWeight,
    s?.color,
    s?.strokeColor,
    s?.strokeWidth,
    s?.background,
    s?.fontFamily,
    s?.align,
    scratch.width,
    scratch.height,
    scale,
  ]);
  const cached = scratch.textCache.get(key);
  if (cached) return cached;
  const canvas = buildTextCanvas(clip, scratch.width, scratch.height, scale);
  if (scratch.textCache.size >= MAX_TEXT_CACHE) {
    const first = scratch.textCache.keys().next().value;
    if (first !== undefined) scratch.textCache.delete(first);
  }
  scratch.textCache.set(key, canvas);
  return canvas;
}

function colorFilters(brightness: number, contrast: number, saturation: number): string {
  const b = Math.abs(brightness - 1) > 0.002;
  const c = Math.abs(contrast - 1) > 0.002;
  const s = Math.abs(saturation - 1) > 0.002;
  if (!b && !c && !s) return '';
  const parts: string[] = [];
  if (b) parts.push(`brightness(${brightness.toFixed(3)})`);
  if (c) parts.push(`contrast(${contrast.toFixed(3)})`);
  if (s) parts.push(`saturate(${saturation.toFixed(3)})`);
  return parts.join(' ');
}

async function resolveClipSource(
  clip: Clip,
  timelineUs: number,
  source: RenderSource,
  scratch: RenderScratch,
  scale: number,
): Promise<CanvasImageSource | null> {
  if (clip.kind === 'text') return getTextSource(scratch, clip, scale);
  if (!clip.assetId) return null;
  if (clip.kind === 'image') return (await source.getImageFrame(clip.assetId)) as CanvasImageSource | null;
  return (await source.getVideoFrame(clip.assetId, clipSourceTimeUs(clip, timelineUs), clip.id)) as CanvasImageSource | null;
}

interface DrawOptions {
  opacityMultiplier?: number;
  offsetX?: number;
  offsetY?: number;
}

async function drawClipLayer(
  ctx: C2D,
  clip: Clip,
  timelineUs: number,
  project: Project,
  scale: number,
  source: RenderSource,
  scratch: RenderScratch,
  options: DrawOptions = {},
): Promise<void> {
  const W = scratch.width;
  const H = scratch.height;
  const local = clamp(timelineUs - clip.startUs, 0, clip.durationUs);
  const opacity = sampleProp(clip, 'opacity', local);
  const fade = clipFadeFactor(clip, timelineUs);
  const alpha = clamp(opacity * fade * (options.opacityMultiplier ?? 1), 0, 1);
  if (alpha <= 0.002) return;

  const image = await resolveClipSource(clip, timelineUs, source, scratch, scale);
  if (!image) return;

  const x = sampleProp(clip, 'x', local);
  const y = sampleProp(clip, 'y', local);
  const clipScale = Math.max(0.001, sampleProp(clip, 'scale', local));
  const rotation = sampleProp(clip, 'rotation', local);
  const brightness = Math.max(0, sampleProp(clip, 'brightness', local));
  const contrast = Math.max(0, sampleProp(clip, 'contrast', local));
  const saturation = Math.max(0, sampleProp(clip, 'saturation', local));
  const filter = colorFilters(brightness, contrast, saturation);
  const dx = x * scale + (options.offsetX ?? 0);
  const dy = y * scale + (options.offsetY ?? 0);

  // Common case: untransformed, opaque, unfiltered full-frame draw. Skip state setup entirely.
  if (alpha === 1 && !filter && rotation === 0 && clipScale === 1 && dx === 0 && dy === 0) {
    ctx.drawImage(image, 0, 0, W, H);
    return;
  }

  ctx.save();
  if (alpha !== 1) ctx.globalAlpha = alpha;
  if (filter) ctx.filter = filter;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (rotation === 0 && clipScale === 1) {
    ctx.drawImage(image, dx, dy, W, H);
  } else {
    ctx.translate(W / 2 + dx, H / 2 + dy);
    if (rotation !== 0) ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(clipScale, clipScale);
    ctx.drawImage(image, -W / 2, -H / 2, W, H);
  }
  ctx.restore();
}

async function drawVisualState(
  ctx: C2D,
  state: VisualTrackState,
  timelineUs: number,
  project: Project,
  scale: number,
  source: RenderSource,
  scratch: RenderScratch,
  isBaseTrack: boolean,
): Promise<void> {
  if (state.kind === 'single') {
    await drawClipLayer(ctx, state.clip, timelineUs, project, scale, source, scratch);
    return;
  }
  const { from, to, transition, progress } = state;
  const W = scratch.width;
  const H = scratch.height;
  const p = clamp(progress, 0, 1);

  if (transition.type === 'dissolve') {
    await drawClipLayer(ctx, from, timelineUs, project, scale, source, scratch);
    const layer = scratch.layerCtx;
    layer.save();
    layer.setTransform(1, 0, 0, 1, 0, 0);
    layer.globalAlpha = 1;
    layer.filter = 'none';
    layer.clearRect(0, 0, W, H);
    layer.restore();
    await drawClipLayer(layer, to, timelineUs, project, scale, source, scratch);
    ctx.save();
    ctx.globalAlpha = p;
    ctx.drawImage(scratch.layer, 0, 0);
    ctx.restore();
    return;
  }

  if (transition.type === 'dipBlack' || transition.type === 'dipWhite') {
    if (isBaseTrack) {
      ctx.save();
      ctx.fillStyle = transition.type === 'dipBlack' ? '#000000' : '#ffffff';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    }
    if (p < 0.5) {
      await drawClipLayer(ctx, from, timelineUs, project, scale, source, scratch, {
        opacityMultiplier: 1 - 2 * p,
      });
    } else if (p > 0.5) {
      await drawClipLayer(ctx, to, timelineUs, project, scale, source, scratch, {
        opacityMultiplier: 2 * p - 1,
      });
    }
    return;
  }

  if (transition.type === 'wipeLeft' || transition.type === 'wipeRight') {
    await drawClipLayer(ctx, from, timelineUs, project, scale, source, scratch);
    ctx.save();
    ctx.beginPath();
    if (transition.type === 'wipeLeft') ctx.rect(0, 0, W * p, H);
    else ctx.rect(W * (1 - p), 0, W * p, H);
    ctx.clip();
    await drawClipLayer(ctx, to, timelineUs, project, scale, source, scratch);
    ctx.restore();
    return;
  }

  // Slide / push transitions.
  const dxFrom = transition.type === 'slideLeft' ? -p * W : p * W;
  const dxTo = transition.type === 'slideLeft' ? (1 - p) * W : -(1 - p) * W;
  await drawClipLayer(ctx, from, timelineUs, project, scale, source, scratch, { offsetX: dxFrom });
  await drawClipLayer(ctx, to, timelineUs, project, scale, source, scratch, { offsetX: dxTo });
}

// Project objects are immutable (mutations clone and replace the reference), so per-project
// derived lookup tables can be cached safely for the lifetime of that project reference.
const transitionIndexCache = new WeakMap<Project, TransitionIndex>();
const visualTrackOrderCache = new WeakMap<Project, ReturnType<typeof visualTrackOrder>>();

function cachedTransitionIndex(project: Project): TransitionIndex {
  let index = transitionIndexCache.get(project);
  if (!index) {
    index = buildTransitionIndex(project);
    transitionIndexCache.set(project, index);
  }
  return index;
}

function cachedVisualTracks(project: Project): ReturnType<typeof visualTrackOrder> {
  let tracks = visualTrackOrderCache.get(project);
  if (!tracks) {
    tracks = visualTrackOrder(project);
    visualTrackOrderCache.set(project, tracks);
  }
  return tracks;
}

export async function renderComposition(
  ctx: C2D,
  project: Project,
  timelineUs: number,
  source: RenderSource,
  scratch: RenderScratch,
  background = '#000000',
): Promise<void> {
  const W = scratch.width;
  const H = scratch.height;
  const scale = W / project.width;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.filter = 'none';
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, W, H);

  const index = cachedTransitionIndex(project);
  for (const track of cachedVisualTracks(project)) {
    const state = getTrackVisualState(project, track, timelineUs, index);
    if (!state) continue;
    await drawVisualState(ctx, state, timelineUs, project, scale, source, scratch, track.kind === 'video');
  }
}

/** Approximate untransformed frame size of a clip for selection overlays and hit testing. */
export function clipBaseBox(
  clip: Clip,
  project: Project,
  natural?: { width: number; height: number },
): { width: number; height: number } {
  if (clip.kind === 'text') {
    const style = clip.textStyle;
    const fontPx = style?.fontSize ?? 88;
    const lines = (clip.text ?? '').split('\n');
    const longest = Math.max(1, ...lines.map((line) => Array.from(line).length));
    const width = Math.min(project.width * 0.84, longest * fontPx * 0.95 + fontPx * 0.5);
    const height = lines.length * fontPx * 1.28 + fontPx * 0.32;
    return { width, height };
  }
  const w = natural?.width ?? project.width;
  const h = natural?.height ?? project.height;
  const fit = Math.min(project.width / w, project.height / h);
  return { width: w * fit, height: h * fit };
}

export type ImageAnchor = 'center' | 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';

/**
 * Computes the centered x/y props that dock an image clip to a frame anchor with a
 * small margin, keeping its aspect ratio. Optionally returns a new scale instead
 * of the clip's current static scale (used by size presets).
 */
export function imagePlacement(
  clip: Clip,
  project: Project,
  natural: { width: number; height: number } | undefined,
  anchor: ImageAnchor,
  scaleOverride?: number,
): { x: number; y: number; scale: number } {
  const base = clipBaseBox(clip, project, natural);
  const scale = Math.max(0.01, scaleOverride ?? clip.props.scale);
  const rot = ((clip.props.rotation ?? 0) * Math.PI) / 180;
  const bw = base.width * scale;
  const bh = base.height * scale;
  const halfW = (Math.abs(Math.cos(rot)) * bw + Math.abs(Math.sin(rot)) * bh) / 2;
  const halfH = (Math.abs(Math.sin(rot)) * bw + Math.abs(Math.cos(rot)) * bh) / 2;
  const margin = Math.round(Math.min(project.width, project.height) * 0.05);
  const left = -project.width / 2 + halfW + margin;
  const right = project.width / 2 - halfW - margin;
  const top = -project.height / 2 + halfH + margin;
  const bottom = project.height / 2 - halfH - margin;

  let x = 0;
  let y = 0;
  if (anchor === 'topLeft' || anchor === 'bottomLeft') x = left;
  else if (anchor === 'topRight' || anchor === 'bottomRight') x = right;
  if (anchor === 'topLeft' || anchor === 'topRight') y = top;
  else if (anchor === 'bottomLeft' || anchor === 'bottomRight') y = bottom;
  // Oversized images can invert the free span; centre them on that axis instead of flipping sides.
  if (x !== 0 && left > right) x = 0;
  if (y !== 0 && top > bottom) y = 0;
  return { x: Math.round(x), y: Math.round(y), scale };
}

export function clampSourceToAsset(sourceTimeUs: number, assetDurationUs: number): number {
  if (assetDurationUs <= 0) return 0;
  return clamp(sourceTimeUs, 0, Math.max(0, assetDurationUs - 1_000));
}

export { isTransitionCrossfade };
