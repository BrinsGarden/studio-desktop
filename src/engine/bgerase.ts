import { createCanvas } from './types';
import type { PixelPatch } from './brush';

/**
 * Background Eraser (like Photoshop's): erases only pixels that match a sampled color,
 * so you can scrub along an edge and keep the subject.
 */

export type BgSampling = 'continuous' | 'once' | 'swatch';
export type BgLimits = 'contiguous' | 'discontiguous';

export interface BgEraseSettings {
  sampling: BgSampling;
  limits: BgLimits;
  /** 0..100 — how different a color can be from the sample and still get erased. */
  tolerance: number;
  /** Color used when sampling is 'swatch' (Alt+click to pick). */
  swatch: string;
  /** Never erase colors close to protectColor. */
  protect: boolean;
  protectColor: string;
  /** Strip leftover background color from semi-erased edge pixels. */
  decontam: boolean;
}

export const DEFAULT_BG_ERASE: BgEraseSettings = {
  sampling: 'continuous',
  limits: 'contiguous',
  tolerance: 35,
  swatch: '#ffffff',
  protect: false,
  protectColor: '#000000',
  decontam: true,
};

export type RGB = [number, number, number];

export function hexToRgb(hex: string): RGB {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Color difference on a 0..100 scale (largest channel difference). */
function diff(r: number, g: number, b: number, s: RGB): number {
  return (Math.max(Math.abs(r - s[0]), Math.abs(g - s[1]), Math.abs(b - s[2])) / 255) * 100;
}

/** How strongly a color matches: 1 well inside tolerance, easing to 0 at the tolerance edge. */
function matchWeight(d: number, tol: number): number {
  if (tol <= 0) return d <= 0.5 ? 1 : 0;
  const inner = tol * 0.6;
  if (d <= inner) return 1;
  if (d >= tol) return 0;
  const t = (d - inner) / (tol - inner);
  return 1 - t * t * (3 - 2 * t);
}

export interface DabParams {
  /** Center of the dab, relative to the region's top-left. */
  cx: number;
  cy: number;
  radius: number;
  /** 0..1 */
  hardness: number;
  /** 0..1 — how much alpha one dab removes. */
  strength: number;
  sample: RGB;
  tolerance: number;
  contiguous: boolean;
  protect: RGB | null;
  decontam: boolean;
}

/**
 * Erase one dab inside a region. `cur` is edited in place; `orig` is the same region before the
 * stroke began (used for color matching, so already-erased pixels don't confuse later dabs).
 * `clip` (optional) is a 0..255 alpha limit per pixel, e.g. the active selection.
 */
export function bgEraseDab(
  cur: Uint8ClampedArray,
  orig: Uint8ClampedArray,
  w: number,
  h: number,
  p: DabParams,
  clip: Uint8ClampedArray | null = null,
): boolean {
  const r = p.radius;
  const hardR = r * Math.min(0.99, Math.max(0, p.hardness));
  const x0 = Math.max(0, Math.floor(p.cx - r));
  const y0 = Math.max(0, Math.floor(p.cy - r));
  const x1 = Math.min(w - 1, Math.ceil(p.cx + r));
  const y1 = Math.min(h - 1, Math.ceil(p.cy + r));
  if (x1 < x0 || y1 < y0) return false;

  const falloff = (x: number, y: number) => {
    const d = Math.hypot(x + 0.5 - p.cx, y + 0.5 - p.cy);
    if (d >= r) return 0;
    if (d <= hardR) return 1;
    return 1 - (d - hardR) / (r - hardR);
  };
  const weight = (i: number) => {
    const o = i * 4;
    if (orig[o + 3] === 0) return 0;
    const rr = orig[o];
    const gg = orig[o + 1];
    const bb = orig[o + 2];
    if (p.protect && diff(rr, gg, bb, p.protect) <= Math.max(p.tolerance, 8)) return 0;
    return matchWeight(diff(rr, gg, bb, p.sample), p.tolerance);
  };

  let changed = false;
  const apply = (x: number, y: number, m: number) => {
    const i = y * w + x;
    let a = m * falloff(x, y) * p.strength;
    if (clip) a *= clip[i] / 255;
    if (a <= 0) return;
    const o = i * 4;
    const before = cur[o + 3];
    if (before === 0) return;
    const na = Math.round(before * (1 - a));
    if (na === before) return;
    cur[o + 3] = na;
    changed = true;
    if (p.decontam && orig[o + 3] > 0) {
      // remaining share of the original pixel; un-mix the background color from what's left
      const k = na / orig[o + 3];
      if (k > 0.04 && k < 0.98) {
        const s = p.sample;
        for (let c = 0; c < 3; c++) {
          const v = (orig[o + c] - (1 - k) * s[c]) / k;
          cur[o + c] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
      }
    }
  };

  if (!p.contiguous) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const m = weight(y * w + x);
        if (m > 0) apply(x, y, m);
      }
    }
    return changed;
  }

  // contiguous: flood out from the center through matching pixels inside the brush
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const seen = new Uint8Array(bw * bh);
  const sx = Math.min(x1, Math.max(x0, Math.floor(p.cx)));
  const sy = Math.min(y1, Math.max(y0, Math.floor(p.cy)));
  if (weight(sy * w + sx) <= 0) return false;
  const stack: number[] = [sx, sy];
  seen[(sy - y0) * bw + (sx - x0)] = 1;
  while (stack.length) {
    const y = stack.pop()!;
    const x = stack.pop()!;
    const m = weight(y * w + x);
    if (m <= 0 || falloff(x, y) <= 0) continue;
    apply(x, y, m);
    if (x > x0 && !seen[(y - y0) * bw + (x - 1 - x0)]) { seen[(y - y0) * bw + (x - 1 - x0)] = 1; stack.push(x - 1, y); }
    if (x < x1 && !seen[(y - y0) * bw + (x + 1 - x0)]) { seen[(y - y0) * bw + (x + 1 - x0)] = 1; stack.push(x + 1, y); }
    if (y > y0 && !seen[(y - 1 - y0) * bw + (x - x0)]) { seen[(y - 1 - y0) * bw + (x - x0)] = 1; stack.push(x, y - 1); }
    if (y < y1 && !seen[(y + 1 - y0) * bw + (x - x0)]) { seen[(y + 1 - y0) * bw + (x - x0)] = 1; stack.push(x, y + 1); }
  }
  return changed;
}

/** Average color of opaque pixels in a small square around (x, y), or null if it's all transparent. */
export function sampleColor(data: Uint8ClampedArray, w: number, h: number, x: number, y: number, rad = 1): RGB | null {
  let r = 0, g = 0, b = 0, n = 0;
  for (let yy = Math.max(0, y - rad); yy <= Math.min(h - 1, y + rad); yy++) {
    for (let xx = Math.max(0, x - rad); xx <= Math.min(w - 1, x + rad); xx++) {
      const o = (yy * w + xx) * 4;
      const a = data[o + 3];
      if (a < 128) continue;
      r += data[o];
      g += data[o + 1];
      b += data[o + 2];
      n++;
    }
  }
  return n ? [r / n, g / n, b / n] : null;
}

/** A Background Eraser stroke on a layer canvas. Same shape as Stroke (to / finish / target). */
export class BgEraseStroke {
  readonly target: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private backupCtx: CanvasRenderingContext2D;
  private clipCtx: CanvasRenderingContext2D | null;
  private radius: number;
  private spacing: number;
  private hardness: number;
  private strength: number;
  private settings: BgEraseSettings;
  private sample: RGB | null;
  private protect: RGB | null;
  private last: { x: number; y: number } | null = null;
  private minX = Infinity;
  private minY = Infinity;
  private maxX = -Infinity;
  private maxY = -Infinity;

  constructor(
    target: HTMLCanvasElement,
    diameter: number,
    hardness: number,
    opacity: number,
    settings: BgEraseSettings,
    clip: HTMLCanvasElement | null = null,
  ) {
    this.target = target;
    this.ctx = target.getContext('2d', { willReadFrequently: true })!;
    const backup = createCanvas(target.width, target.height);
    this.backupCtx = backup.getContext('2d', { willReadFrequently: true })!;
    this.backupCtx.drawImage(target, 0, 0);
    this.clipCtx = clip ? clip.getContext('2d', { willReadFrequently: true })! : null;
    this.radius = Math.max(0.5, diameter / 2);
    this.spacing = Math.max(0.5, diameter * 0.2);
    this.hardness = hardness / 100;
    // spread opacity over the overlapping dabs, like the normal brush
    const overlaps = Math.max(1, (this.radius * 2) / this.spacing);
    const op = Math.min(1, Math.max(0.01, opacity / 100));
    this.strength = op >= 1 ? 1 : 1 - Math.pow(1 - op, 1 / overlaps);
    this.settings = settings;
    this.sample = settings.sampling === 'swatch' ? hexToRgb(settings.swatch) : null;
    this.protect = settings.protect ? hexToRgb(settings.protectColor) : null;
  }

  private dab(x: number, y: number) {
    const r = this.radius;
    const W = this.target.width;
    const H = this.target.height;
    const rx = Math.max(0, Math.floor(x - r - 1));
    const ry = Math.max(0, Math.floor(y - r - 1));
    const rx2 = Math.min(W, Math.ceil(x + r + 1));
    const ry2 = Math.min(H, Math.ceil(y + r + 1));
    const w = rx2 - rx;
    const h = ry2 - ry;
    if (w <= 0 || h <= 0) return;
    const orig = this.backupCtx.getImageData(rx, ry, w, h);

    const s = this.settings.sampling;
    if (s === 'continuous' || (s === 'once' && !this.sample)) {
      const c = sampleColor(orig.data, w, h, Math.floor(x - rx), Math.floor(y - ry));
      if (c) this.sample = c;
    }
    if (!this.sample) return;

    const cur = this.ctx.getImageData(rx, ry, w, h);
    let clip: Uint8ClampedArray | null = null;
    if (this.clipCtx) {
      const cd = this.clipCtx.getImageData(rx, ry, w, h).data;
      clip = new Uint8ClampedArray(w * h);
      for (let i = 0; i < w * h; i++) clip[i] = cd[i * 4 + 3];
    }
    const changed = bgEraseDab(
      cur.data,
      orig.data,
      w,
      h,
      {
        cx: x - rx,
        cy: y - ry,
        radius: r,
        hardness: this.hardness,
        strength: this.strength,
        sample: this.sample,
        tolerance: this.settings.tolerance,
        contiguous: this.settings.limits === 'contiguous',
        protect: this.protect,
        decontam: this.settings.decontam,
      },
      clip,
    );
    if (!changed) return;
    this.ctx.putImageData(cur, rx, ry);
    this.minX = Math.min(this.minX, rx);
    this.minY = Math.min(this.minY, ry);
    this.maxX = Math.max(this.maxX, rx2);
    this.maxY = Math.max(this.maxY, ry2);
  }

  to(x: number, y: number) {
    if (!this.last) {
      this.dab(x, y);
      this.last = { x, y };
      return;
    }
    const dx = x - this.last.x;
    const dy = y - this.last.y;
    const dist = Math.hypot(dx, dy);
    if (dist < this.spacing) return;
    const steps = Math.floor(dist / this.spacing);
    for (let i = 1; i <= steps; i++) this.dab(this.last.x + (dx * i) / steps, this.last.y + (dy * i) / steps);
    this.last = { x, y };
  }

  finish(): PixelPatch | null {
    if (!isFinite(this.minX)) return null;
    const x = Math.max(0, Math.floor(this.minX));
    const y = Math.max(0, Math.floor(this.minY));
    const x2 = Math.min(this.target.width, Math.ceil(this.maxX));
    const y2 = Math.min(this.target.height, Math.ceil(this.maxY));
    if (x2 <= x || y2 <= y) return null;
    const after = this.ctx.getImageData(x, y, x2 - x, y2 - y);
    const before = this.backupCtx.getImageData(x, y, x2 - x, y2 - y);
    return { x, y, before, after };
  }
}
