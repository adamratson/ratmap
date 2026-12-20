import { parseHex } from '../overlays/terrain-features';

// Small one-colour map images drawn from geometry: the woodland's trees, the bog's tufts,
// the cliff's teeth. Built by hand rather than on a canvas so they need no DOM and are the
// same bytes everywhere (see stippleImage).

/** Every image here is rendered at 2x its CSS size. */
export const HAND_DRAWN_PIXEL_RATIO = 2;
/** Samples per pixel edge, for antialiasing without a canvas. */
const SUPERSAMPLE = 4;

export interface HandDrawnImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/**
 * RGBA pixels for a `width` x `height` CSS px image in one colour, covered wherever
 * `covers(x, y)` (CSS px) says so. Straight (not premultiplied) alpha, as addImage expects.
 */
export function drawImage(
  width: number,
  height: number,
  color: string,
  covers: (x: number, y: number) => boolean,
): HandDrawnImage {
  const [r, g, b] = parseHex(color);
  const pw = width * HAND_DRAWN_PIXEL_RATIO;
  const ph = height * HAND_DRAWN_PIXEL_RATIO;
  const data = new Uint8ClampedArray(pw * ph * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const u = (x + (sx + 0.5) / SUPERSAMPLE) / HAND_DRAWN_PIXEL_RATIO;
          const v = (y + (sy + 0.5) / SUPERSAMPLE) / HAND_DRAWN_PIXEL_RATIO;
          if (covers(u, v)) covered++;
        }
      }
      if (covered === 0) continue;
      const at = (y * pw + x) * 4;
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = Math.round((covered / samples) * 255);
    }
  }
  return { width: pw, height: ph, data };
}

/** Whether (x, y) is within `halfWidth` of the segment from (ax, ay) to (bx, by): a stroke. */
export function onStroke(
  x: number,
  y: number,
  [ax, ay]: readonly [number, number],
  [bx, by]: readonly [number, number],
  halfWidth: number,
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy)) <= halfWidth;
}

/**
 * Whether (x, y) is on any of `marks`, each drawn at every given position and wrapped at
 * the tile's edges, so a pattern tiles without a seam.
 */
export function onTiledMark(
  x: number,
  y: number,
  tile: number,
  positions: ReadonlyArray<readonly [number, number]>,
  mark: (dx: number, dy: number) => boolean,
): boolean {
  for (const [px, py] of positions) {
    for (const ox of [-tile, 0, tile]) {
      for (const oy of [-tile, 0, tile]) {
        if (mark(x - (px + ox), y - (py + oy))) return true;
      }
    }
  }
  return false;
}
