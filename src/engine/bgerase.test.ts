import { describe, expect, it } from 'vitest';
import { bgEraseDab, sampleColor, type DabParams } from './bgerase';

/** 20x20: left half white background, right half red subject. */
function scene(): Uint8ClampedArray {
  const px = new Uint8ClampedArray(20 * 20 * 4);
  for (let y = 0; y < 20; y++)
    for (let x = 0; x < 20; x++) {
      const o = (y * 20 + x) * 4;
      if (x < 10) px.set([255, 255, 255, 255], o);
      else px.set([200, 20, 20, 255], o);
    }
  return px;
}

const base: DabParams = {
  cx: 10,
  cy: 10,
  radius: 8,
  hardness: 1,
  strength: 1,
  sample: [255, 255, 255],
  tolerance: 30,
  contiguous: true,
  protect: null,
  decontam: false,
};
const alpha = (px: Uint8ClampedArray, x: number, y: number) => px[(y * 20 + x) * 4 + 3];

describe('background eraser', () => {
  it('erases the sampled color and keeps the subject', () => {
    const orig = scene();
    const cur = orig.slice();
    bgEraseDab(cur, orig, 20, 20, { ...base, cx: 8 });
    expect(alpha(cur, 6, 10)).toBe(0);
    expect(alpha(cur, 13, 10)).toBe(255);
  });

  it('contiguous mode erases nothing when the + is on the subject', () => {
    const orig = scene();
    const cur = orig.slice();
    expect(bgEraseDab(cur, orig, 20, 20, { ...base, cx: 13 })).toBe(false);
    expect(alpha(cur, 6, 10)).toBe(255);
  });

  it('protect color keeps matching pixels', () => {
    const orig = scene();
    const cur = orig.slice();
    bgEraseDab(cur, orig, 20, 20, { ...base, cx: 8, contiguous: false, protect: [255, 255, 255] });
    expect(alpha(cur, 6, 10)).toBe(255);
  });

  it('samples only opaque pixels', () => {
    const px = scene();
    expect(sampleColor(px, 20, 20, 3, 3)).toEqual([255, 255, 255]);
    for (let i = 3; i < px.length; i += 4) px[i] = 0;
    expect(sampleColor(px, 20, 20, 3, 3)).toBeNull();
  });
});
