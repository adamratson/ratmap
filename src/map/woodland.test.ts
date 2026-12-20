import { describe, expect, it } from 'vitest';
import { mapInk } from './flavor';
import { ratmapBasemapLayers } from './landuse';
import {
  WOODLAND_TREES_MIN_ZOOM,
  treePatternFor,
  treePatternId,
  treePatternImage,
  woodlandSwatch,
  woodlandTreesLayer,
} from './woodland';

function pixel(image: ReturnType<typeof treePatternImage>, x: number, y: number): number[] {
  const at = (y * image.width + x) * 4;
  return Array.from(image.data.slice(at, at + 4));
}

describe('treePatternImage', () => {
  const image = treePatternImage(mapInk('light'));

  it('is a 28 px tile at 2x', () => {
    expect([image.width, image.height]).toEqual([56, 56]);
    expect(image.data).toHaveLength(56 * 56 * 4);
  });

  it('draws each tree solid in the tree ink, crown and trunk', () => {
    // First tree at (7, 7) CSS px: crown centred 1.2 px above, trunk below.
    expect(pixel(image, 14, 11)).toEqual([0x6f, 0x8e, 0x6b, 255]); // crown
    expect(pixel(image, 14, 19)[3]).toBeGreaterThan(0); // trunk
    expect(pixel(image, 42, 39)).toEqual([0x6f, 0x8e, 0x6b, 255]); // second tree's crown
  });

  it('leaves the ground between trees clear, so the wood fill shows through', () => {
    expect(pixel(image, 42, 14)[3]).toBe(0);
    expect(pixel(image, 14, 42)[3]).toBe(0);
    expect(pixel(image, 0, 0)[3]).toBe(0);
    const covered = Array.from({ length: image.width * image.height }, (_, i) => image.data[i * 4 + 3]).filter(
      (alpha) => alpha > 0,
    ).length;
    expect(covered / (image.width * image.height)).toBeLessThan(0.1);
  });

  it('tiles without a seam: opposite edges match', () => {
    const px = image.width;
    for (let i = 0; i < px; i++) {
      // Nothing touches the edge, so both edges are clear and so continuous.
      expect(pixel(image, 0, i)[3]).toBe(pixel(image, px - 1, i)[3]);
      expect(pixel(image, i, 0)[3]).toBe(pixel(image, i, px - 1)[3]);
    }
  });

  it('draws the night trees in the night ink', () => {
    expect(pixel(treePatternImage(mapInk('dark')), 14, 11)).toEqual([0x4a, 0x6a, 0x55, 255]);
  });
});

describe('treePatternFor', () => {
  it('answers either theme and nothing else', () => {
    expect(treePatternFor(treePatternId('light'))?.width).toBe(56);
    expect(treePatternFor(treePatternId('dark'))?.width).toBe(56);
    expect(treePatternFor('ratmap-parking-light')).toBeNull();
  });
});

describe('woodlandTreesLayer', () => {
  it('patterns both woodland kinds from z14, fading in by z15', () => {
    const layer = woodlandTreesLayer('basemap', 'dark');
    expect(layer).toMatchObject({
      type: 'fill',
      source: 'basemap',
      'source-layer': 'landuse',
      minzoom: WOODLAND_TREES_MIN_ZOOM,
      filter: ['in', ['get', 'kind'], ['literal', ['wood', 'forest']]],
      paint: {
        'fill-pattern': treePatternId('dark'),
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 15, 1],
      },
    });
  });

  it('sits among the landuse fills, under the water, roads and contours', () => {
    const ids = ratmapBasemapLayers('basemap', 'light').map((layer) => layer.id);
    const trees = ids.indexOf('landuse_wood_trees');
    expect(trees).toBe(ids.indexOf('landuse_park') + 2);
    expect(trees).toBeLessThan(ids.indexOf('water_stream'));
    expect(trees).toBeLessThan(ids.indexOf('water'));
  });

  it('is left out with the rest of the ground when only labels are wanted', () => {
    const ids = ratmapBasemapLayers('basemap', 'light', { labelsOnly: true }).map((layer) => layer.id);
    expect(ids).not.toContain('landuse_wood_trees');
  });
});

describe('woodlandSwatch', () => {
  it('draws the legend in the map\'s own wood fill and tree ink', () => {
    const swatch = woodlandSwatch(mapInk('light'));
    expect(swatch).toContain('fill="#b9cbb5"');
    expect(swatch).toContain('fill="#6f8e6b"');
  });
});
