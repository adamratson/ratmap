import { describe, expect, it, vi } from 'vitest';
import type { Map as MLMap } from 'maplibre-gl';
import { supplyMapImages } from './map-images';
import { parkingIconId } from './parking';
import { treePatternId } from './woodland';
import { wetlandPatternId } from './wetland';
import { cliffPatternId } from './cliffs';

function fakeMap() {
  const resolvers: Array<(id: string) => void> = [];
  const images = new Map<string, unknown>();
  const map = {
    setMissingStyleImageResolver: vi.fn((resolver: (id: string) => void) => resolvers.push(resolver)),
    hasImage: vi.fn((id: string) => images.has(id)),
    addImage: vi.fn((id: string, image: unknown) => images.set(id, image)),
  } as unknown as MLMap;
  return { map, images, fire: (id: string) => resolvers.forEach((resolve) => resolve(id)) };
}

describe('supplyMapImages', () => {
  it('answers a missing parking sign or woodland, bog or cliff pattern for either theme, at 2x', () => {
    const { map, images, fire } = fakeMap();
    supplyMapImages(map);
    expect(map.setMissingStyleImageResolver).toHaveBeenCalledTimes(1);

    const ids = [parkingIconId('light'), parkingIconId('dark'), treePatternId('light'), treePatternId('dark'), wetlandPatternId('light'), wetlandPatternId('dark'), cliffPatternId('light'), cliffPatternId('dark')];
    ids.forEach(fire);
    expect([...images.keys()]).toEqual(ids);
    expect(map.addImage).toHaveBeenCalledWith(treePatternId('dark'), expect.anything(), { pixelRatio: 2 });
  });

  it('adds an image only once', () => {
    const { map, fire } = fakeMap();
    supplyMapImages(map);
    fire(treePatternId('light'));
    fire(treePatternId('light'));
    expect(map.addImage).toHaveBeenCalledTimes(1);
  });

  it('leaves every other missing image alone', () => {
    const { map, images, fire } = fakeMap();
    supplyMapImages(map);
    fire('cafe');
    expect(images.size).toBe(0);
  });
});
