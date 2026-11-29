import { describe, expect, it } from 'vitest';
import {
  DETAIL_BOOST,
  MAP_CSS_PX_PER_MM,
  MARGIN_MM,
  MAX_MAP_MM,
  MIN_MAP_MM,
  PAGE_PX_PER_MM,
  PRINT_SCALES,
  a4Map,
  a4Orientation,
  clampMapSize,
  formatScale,
  groundSize,
  mapCssPx,
  pagePxPerMm,
  mapMmFromCssPx,
  metresPerCssPx,
  parallelCircumference,
  scaleBar,
  sheetLayout,
  zoomForScale,
} from './sheet-geometry';

describe('sheetLayout', () => {
  it('fits the map and footer inside the margins of an A4 page', () => {
    for (const orientation of ['portrait', 'landscape'] as const) {
      const { page, map, footer } = sheetLayout(a4Map(orientation));
      expect(page.w * page.h).toBe(210 * 297);
      expect(map.x).toBe(MARGIN_MM);
      expect(footer.y + footer.h).toBe(page.h - MARGIN_MM);
      expect(map.x + map.w).toBe(page.w - MARGIN_MM);
    }
    expect(sheetLayout(a4Map('portrait')).page).toEqual({ w: 210, h: 297 });
    expect(sheetLayout(a4Map('landscape')).page).toEqual({ w: 297, h: 210 });
  });

  it('cuts the page to the map, for a sheet of any size', () => {
    const { page, map, footer } = sheetLayout({ w: 400, h: 150 });
    expect(map).toEqual({ x: MARGIN_MM, y: MARGIN_MM, w: 400, h: 150 });
    expect(page).toEqual({ w: 400 + 2 * MARGIN_MM, h: 150 + 2 * MARGIN_MM + footer.h });
    expect(footer).toMatchObject({ x: MARGIN_MM, y: MARGIN_MM + 150, w: 400 });
  });

  it('never makes the map wider than its margin, only a fraction of a mm narrower', () => {
    for (const orientation of ['portrait', 'landscape'] as const) {
      const layout = sheetLayout(a4Map(orientation));
      const css = mapCssPx(layout);
      const w = mapMmFromCssPx(css.w);
      expect(w).toBeLessThanOrEqual(layout.map.w);
      expect(layout.map.w - w).toBeLessThan(1 / MAP_CSS_PX_PER_MM);
    }
  });
});

describe('parallelCircumference', () => {
  it('is the WGS84 equator at 0°, and nothing at the pole', () => {
    expect(parallelCircumference(0)).toBeCloseTo(40_075_016.686, 2);
    expect(parallelCircumference(90)).toBeCloseTo(0, 6);
  });

  it('is longer than the sphere would give at mid-latitudes (prime-vertical radius)', () => {
    const sphere = 2 * Math.PI * 6_371_008.8 * Math.cos((56.8 * Math.PI) / 180);
    const ratio = parallelCircumference(56.8) / sphere;
    expect(ratio).toBeGreaterThan(1.003);
    expect(ratio).toBeLessThan(1.005);
  });
});

describe('zoomForScale', () => {
  it('makes a mm of paper cover `scale` mm of ground, east-west at the centre', () => {
    for (const lat of [0, 46.5, 56.8, -43.6]) {
      for (const scale of PRINT_SCALES) {
        const z = zoomForScale(scale, lat);
        const groundMetresPerPaperMm = metresPerCssPx(z, lat) * MAP_CSS_PX_PER_MM;
        expect(groundMetresPerPaperMm).toBeCloseTo(scale / 1000, 9);
      }
    }
  });

  it('renders DETAIL_BOOST zooms above the screen-sized zoom for the same scale', () => {
    // At screen symbol sizes, 1:25 000 in Scotland is z12.665 — under the z13 where every
    // contour is drawn. The boost is what brings the detail onto the paper.
    expect(zoomForScale(25_000, 56.8)).toBeCloseTo(12.665 + DETAIL_BOOST, 3);
    expect(zoomForScale(50_000, 56.8)).toBeCloseTo(11.665 + DETAIL_BOOST, 3);
  });

  it('halving the scale is exactly one zoom level', () => {
    expect(zoomForScale(25_000, 50) - zoomForScale(50_000, 50)).toBeCloseTo(1, 12);
    expect(zoomForScale(50_000, 50) - zoomForScale(100_000, 50)).toBeCloseTo(1, 12);
  });

  it('draws 1:10 000 at full detail and 1:100 000 below the path network', () => {
    // In Scotland: 1:10 000 at z14.0, past every zoom the style switches detail on at;
    // 1:100 000 at z10.7, under the z12 the paths start at — the national and regional
    // routes (from z10) are the only paths on it.
    expect(zoomForScale(10_000, 56.8)).toBeGreaterThan(14);
    expect(zoomForScale(100_000, 56.8)).toBeLessThan(12);
    expect(zoomForScale(100_000, 56.8)).toBeGreaterThan(10);
  });
});

describe('groundSize', () => {
  it('covers about 4.7 × 6.6 km on a portrait 1:25 000 sheet', () => {
    const ground = groundSize(sheetLayout(a4Map('portrait')), 25_000);
    expect(ground.w).toBeCloseTo(4750, -1);
    expect(ground.h).toBeCloseTo(6575, -1);
  });

  it('covers 1.9 × 2.6 km at 1:10 000 and 19 × 26 km at 1:100 000', () => {
    const near = groundSize(sheetLayout(a4Map('portrait')), 10_000);
    const far = groundSize(sheetLayout(a4Map('portrait')), 100_000);
    expect(near.w).toBeCloseTo(1900, -1);
    expect(near.h).toBeCloseTo(2630, -1);
    expect(far.w).toBeCloseTo(19_000, -2);
    expect(far.h).toBeCloseTo(26_300, -2);
  });
});

describe('scaleBar', () => {
  it('picks a round length and gives its true printed length', () => {
    expect(scaleBar(25_000, 40)).toEqual({ metres: 1000, mm: 40, divisions: 5 });
    expect(scaleBar(50_000, 40)).toEqual({ metres: 2000, mm: 40, divisions: 4 });
    // The footer's 40 mm: a quarter-kilometre close in, two kilometres far out.
    expect(scaleBar(10_000, 40)).toEqual({ metres: 250, mm: 25, divisions: 5 });
    expect(scaleBar(100_000, 40)).toEqual({ metres: 2000, mm: 20, divisions: 4 });
  });
});

describe('formatScale', () => {
  it('groups thousands with a thin space', () => {
    expect(formatScale(25_000)).toBe('1:25 000');
    expect(formatScale(10_000)).toBe('1:10 000');
    expect(formatScale(100_000)).toBe('1:100 000');
  });
});

describe('the size of a sheet', () => {
  it('has A4 portrait and landscape as presets, and knows them again', () => {
    expect(a4Map('portrait')).toEqual({ w: 190, h: 263 });
    expect(a4Map('landscape')).toEqual({ w: 277, h: 176 });
    expect(a4Orientation({ w: 190, h: 263 })).toBe('portrait');
    expect(a4Orientation({ w: 277, h: 176 })).toBe('landscape');
    expect(a4Orientation({ w: 250, h: 263 })).toBeNull();
  });

  it('holds a size to what a sheet can be, in whole mm', () => {
    // The footer needs 130 mm across; a metre is as big as a sheet goes.
    expect(clampMapSize({ w: 40, h: 20 })).toEqual(MIN_MAP_MM);
    expect(clampMapSize({ w: 5000, h: 1200 })).toEqual({ w: MAX_MAP_MM, h: MAX_MAP_MM });
    expect(clampMapSize({ w: 250.4, h: 333.6 })).toEqual({ w: 250, h: 334 });
    expect(clampMapSize({ w: Number.NaN, h: 200 })).toEqual({ w: MIN_MAP_MM.w, h: 200 });
  });
});

describe('pagePxPerMm', () => {
  it('prints A4 and A3 at full resolution', () => {
    expect(pagePxPerMm(sheetLayout(a4Map('portrait')))).toBe(PAGE_PX_PER_MM);
    expect(pagePxPerMm(sheetLayout(a4Map('landscape')))).toBe(PAGE_PX_PER_MM);
    // The map of an A3 sheet.
    expect(pagePxPerMm(sheetLayout({ w: 277, h: 386 }))).toBe(PAGE_PX_PER_MM);
  });

  it('prints a bigger sheet at less, inside every canvas limit', () => {
    for (const size of [
      { w: 400, h: 560 },
      { w: 1000, h: 300 },
      { w: MAX_MAP_MM, h: MAX_MAP_MM },
    ]) {
      const layout = sheetLayout(size);
      const pxPerMm = pagePxPerMm(layout);
      expect(pxPerMm).toBeLessThan(PAGE_PX_PER_MM);
      // One canvas for the page: iOS Safari refuses one over 16.7 million px.
      expect(layout.page.w * pxPerMm * layout.page.h * pxPerMm).toBeLessThanOrEqual(16_000_000 + 1);
      // And the map's own: MapLibre's 4096 a side.
      expect(Math.max(size.w, size.h) * pxPerMm).toBeLessThanOrEqual(4096 + 1e-6);
    }
    // A metre square is a poster: about 100 dpi.
    expect(pagePxPerMm(sheetLayout({ w: MAX_MAP_MM, h: MAX_MAP_MM })) * 25.4).toBeGreaterThan(95);
  });
});
