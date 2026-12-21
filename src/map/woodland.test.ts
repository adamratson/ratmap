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

  it('is a 112 px tile at 2x', () => {
    expect([image.width, image.height]).toEqual([224, 224]);
    expect(image.data).toHaveLength(224 * 224 * 4);
  });

  it('draws each tree solid in the tree ink, crown and trunk', () => {
    // Trees stand at these CSS px: the crown is centred 2 px above, the trunk hangs below.
    for (const [x, y] of [[24, 30], [82, 18], [44, 88], [98, 72]]) {
      expect(pixel(image, x * 2, (y - 2) * 2)).toEqual([0x6f, 0x8e, 0x6b, 255]);
      expect(pixel(image, x * 2, (y + 4) * 2)).toEqual([0x6f, 0x8e, 0x6b, 255]);
    }
  });

  it('stays sparse: under 2.5% of the wood is tree, the rest clear', () => {
    let covered = 0;
    for (let i = 3; i < image.data.length; i += 4) if (image.data[i] > 0) covered++;
    expect(covered).toBeGreaterThan(0);
    expect(covered / (image.width * image.height)).toBeLessThan(0.025);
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
    expect(pixel(treePatternImage(mapInk('dark')), 48, 56)).toEqual([0x4a, 0x6a, 0x55, 255]);
  });
});

describe('treePatternFor', () => {
  it('answers either theme and nothing else', () => {
    expect(treePatternFor(treePatternId('light'))?.width).toBe(224);
    expect(treePatternFor(treePatternId('dark'))?.width).toBe(224);
    expect(treePatternFor('ratmap-parking-light')).toBeNull();
  });
});

describe('woodlandTreesLayer', () => {
  it('patterns both woodland kinds from z13, fading in by z14', () => {
    const layer = woodlandTreesLayer('basemap', 'dark');
    expect(layer).toMatchObject({
      type: 'fill',
      source: 'basemap',
      'source-layer': 'landuse',
      minzoom: WOODLAND_TREES_MIN_ZOOM,
      filter: ['in', ['get', 'kind'], ['literal', ['wood', 'forest']]],
      paint: {
        'fill-pattern': treePatternId('dark'),
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 14, 1],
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
