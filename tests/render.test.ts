import { describe, expect, it } from 'vitest';
import { imagePlacement } from '../src/core/render';
import { DEFAULT_PROPS, type Clip } from '../src/core/types';
import { makeClip, withClips } from './helpers';

const natural = { width: 1280, height: 720 };

function imageClip(props: Partial<Clip['props']> = {}, over: Partial<Clip> = {}): Clip {
  return makeClip('img', 0, 4, {
    kind: 'image',
    assetId: 'asset-image',
    props: { ...DEFAULT_PROPS, scale: 0.5, ...props },
    ...over,
  });
}

describe('imagePlacement', () => {
  // 1920x1080 project, 1280x720 image -> contained base box is 1920x1080; at scale 0.5 -> 960x540.
  // Margin is 5% of the short side = 54px.
  it('centres and docks an image at frame anchors with a margin', () => {
    const clip = imageClip();
    const p = withClips([clip]);
    expect(imagePlacement(clip, p, natural, 'center')).toEqual({ x: 0, y: 0, scale: 0.5 });
    expect(imagePlacement(clip, p, natural, 'topLeft')).toEqual({ x: -426, y: -216, scale: 0.5 });
    expect(imagePlacement(clip, p, natural, 'topRight')).toEqual({ x: 426, y: -216, scale: 0.5 });
    expect(imagePlacement(clip, p, natural, 'bottomLeft')).toEqual({ x: -426, y: 216, scale: 0.5 });
    expect(imagePlacement(clip, p, natural, 'bottomRight')).toEqual({ x: 426, y: 216, scale: 0.5 });
  });

  it('honours the current rotation when computing the anchored box', () => {
    const clip = imageClip({ rotation: 90 });
    const p = withClips([clip]);
    // A 90deg rotated 960x540 box occupies 540x960: half extents 270 x 480.
    expect(imagePlacement(clip, p, natural, 'topLeft')).toEqual({ x: -636, y: -6, scale: 0.5 });
    expect(imagePlacement(clip, p, natural, 'bottomRight')).toEqual({ x: 636, y: 6, scale: 0.5 });
  });

  it('returns a scale override and centres oversized images instead of flipping anchors', () => {
    const clip = imageClip({ scale: 1 });
    const p = withClips([clip]);
    expect(imagePlacement(clip, p, natural, 'topLeft')).toMatchObject({ x: 0, y: 0, scale: 1 });
    const bigger = imagePlacement(clip, p, natural, 'bottomRight', 2);
    expect(bigger).toEqual({ x: 0, y: 0, scale: 2 });
  });
});
