import { describe, expect, it } from 'vitest';
import { mapInk } from './flavor';
import { isOverGroundLayer, ratmapBasemapLayers } from './landuse';
import { cliffLayer, cliffPatternFor, cliffPatternId, cliffPatternImage, cliffSwatch } from './cliffs';

function alpha(image: ReturnType<typeof cliffPatternImage>, x: number, y: number): number {
  return image.data[(y * image.width + x) * 4 + 3];
}

describe('cliffPatternImage', () => {
  const image = cliffPatternImage(mapInk('light'));

  it('is one 6 px tooth along a 10 px wide line, at 2x', () => {
    expect([image.width, image.height]).toEqual([12, 20]);
  });

  it('runs the spine down the middle, the whole length, in the cliff ink', () => {
    for (let x = 0; x < image.width; x++) expect(alpha(image, x, 10)).toBe(255);
    expect(Array.from(image.data.slice((10 * 12 + 3) * 4, (10 * 12 + 3) * 4 + 3))).toEqual([0x52, 0x4b, 0x44]);
  });

  it('hangs the tooth from the top half only, tapering to a point', () => {
    // The top half is what MapLibre lays on the right of the line (DROP_SIDE): the drop.
    expect(alpha(image, 6, 6)).toBeGreaterThan(200); // tooth, near its base
    expect(alpha(image, 6, 3)).toBeGreaterThan(0); // nearer its point
    expect(alpha(image, 1, 6)).toBe(0); // beside the tooth
    expect(alpha(image, 6, 1)).toBe(0); // past its point
    for (let y = 12; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) expect(alpha(image, x, y)).toBe(0); // the other half
    }
  });
});

describe('cliffPatternFor', () => {
  it('answers either theme and nothing else', () => {
    expect(cliffPatternFor(cliffPatternId('light'))?.width).toBe(12);
    expect(cliffPatternFor(cliffPatternId('dark'))?.width).toBe(12);
    expect(cliffPatternFor('ratmap-trees-light')).toBeNull();
  });
});

describe('cliffLayer', () => {
  it('draws only the earth layer\'s cliff lines, from z13, full width by z15', () => {
    expect(cliffLayer('basemap', 'dark')).toMatchObject({
      id: 'earth_cliffs',
      type: 'line',
      'source-layer': 'earth',
      minzoom: 13,
      filter: [
        'all',
        ['==', ['get', 'kind'], 'cliff'],
        ['in', ['geometry-type'], ['literal', ['LineString', 'MultiLineString']]],
      ],
      paint: {
        'line-pattern': cliffPatternId('dark'),
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 7, 15, 10],
      },
    });
  });

  it('sits just over the water, over the ground and contours but under roads and paths', () => {
    const ids = ratmapBasemapLayers('basemap', 'light').map((layer) => layer.id);
    const cliffs = ids.indexOf('earth_cliffs');
    expect(cliffs).toBe(ids.indexOf('water') + 1);
    expect(cliffs).toBeLessThan(ids.indexOf('roads_tunnels_other_casing'));
    expect(cliffs).toBeLessThan(ids.indexOf('roads_minor'));
    expect(cliffs).toBeLessThan(ids.indexOf('buildings'));
    expect(isOverGroundLayer('earth_cliffs')).toBe(true);
  });
});

describe('cliffSwatch', () => {
  it('draws the legend in the map\'s own cliff ink', () => {
    expect(cliffSwatch(mapInk('dark'))).toContain('fill="#a39b8f"');
  });
});
