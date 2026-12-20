import { describe, expect, it } from 'vitest';
import { mapInk } from './flavor';
import { ratmapBasemapLayers } from './landuse';
import {
  WETLAND_WASH_OPACITY,
  wetlandLayers,
  wetlandPatternFor,
  wetlandPatternId,
  wetlandPatternImage,
  wetlandSwatch,
} from './wetland';

function alpha(image: ReturnType<typeof wetlandPatternImage>, x: number, y: number): number {
  return image.data[(y * image.width + x) * 4 + 3];
}

describe('wetlandPatternImage', () => {
  const image = wetlandPatternImage(mapInk('light'));

  it('is a 22 px tile at 2x', () => {
    expect([image.width, image.height]).toEqual([44, 44]);
  });

  it('draws each tuft: a level foot and a blade straight up from it', () => {
    // First tuft's foot at (5.5, 7) CSS px.
    expect(alpha(image, 8, 14)).toBeGreaterThan(150); // foot, left of centre
    expect(alpha(image, 11, 10)).toBeGreaterThan(150); // the middle blade
    expect(Array.from(image.data.slice((14 * 44 + 8) * 4, (14 * 44 + 8) * 4 + 3))).toEqual([0x5f, 0x82, 0x96]);
  });

  it('leaves most of the ground clear and nothing on the tile edges', () => {
    const px = image.width;
    for (let i = 0; i < px; i++) {
      expect(alpha(image, 0, i)).toBe(alpha(image, px - 1, i));
      expect(alpha(image, i, 0)).toBe(alpha(image, i, px - 1));
    }
    let covered = 0;
    for (let i = 0; i < px * px; i++) if (image.data[i * 4 + 3] > 0) covered++;
    expect(covered / (px * px)).toBeLessThan(0.15);
  });
});

describe('wetlandPatternFor', () => {
  it('answers either theme and nothing else', () => {
    expect(wetlandPatternFor(wetlandPatternId('light'))?.width).toBe(44);
    expect(wetlandPatternFor(wetlandPatternId('dark'))?.width).toBe(44);
    expect(wetlandPatternFor('ratmap-cliff-light')).toBeNull();
  });
});

describe('wetlandLayers', () => {
  it('washes the wetland in the water colour, then lays the tufts over it, from z13', () => {
    const [wash, tufts] = wetlandLayers('basemap', 'dark');
    const filter = ['==', ['get', 'kind'], 'wetland'];
    expect(wash).toMatchObject({
      id: 'landuse_wetland',
      type: 'fill',
      'source-layer': 'landuse',
      minzoom: 13,
      filter,
      paint: {
        'fill-color': mapInk('dark').wetlandWash,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 14, WETLAND_WASH_OPACITY],
      },
    });
    expect(tufts).toMatchObject({
      id: 'landuse_wetland_tufts',
      minzoom: 13,
      filter,
      paint: { 'fill-pattern': wetlandPatternId('dark') },
    });
  });

  it('sits among the landuse fills, after the trees and under the water', () => {
    const ids = ratmapBasemapLayers('basemap', 'light').map((layer) => layer.id);
    expect(ids.indexOf('landuse_wetland')).toBe(ids.indexOf('landuse_wood_trees') + 1);
    expect(ids.indexOf('landuse_wetland_tufts')).toBe(ids.indexOf('landuse_wetland') + 1);
    expect(ids.indexOf('landuse_wetland_tufts')).toBeLessThan(ids.indexOf('water_stream'));
  });
});

describe('wetlandSwatch', () => {
  it('draws the legend in the map\'s own inks', () => {
    const swatch = wetlandSwatch(mapInk('light'));
    expect(swatch).toContain(`fill="${mapInk('light').wetlandWash}"`);
    expect(swatch).toContain('stroke="#5f8296"');
  });
});
