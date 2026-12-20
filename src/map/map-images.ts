import type { Map as MLMap } from 'maplibre-gl';
import { parkingImageFor } from './parking';
import { treePatternFor } from './woodland';
import { wetlandPatternFor } from './wetland';
import { cliffPatternFor } from './cliffs';

/** Every image this file supplies is drawn at 2x (parking.ts, hand-drawn.ts). */
const PIXEL_RATIO = 2;

/**
 * Supply the map's hand-drawn images — the car park sign, and the woodland, bog and cliff
 * patterns —
 * whenever a style asks for one. Their layers live in the basemap's own layer set (the
 * global style and every downloaded region's copy), so the images have to survive every
 * style replacement; a missing-image resolver covers each one without the theme swap or
 * region restore having to remember (the map hands it to every new style, style.ts at
 * 6.20.0). Icons and fill patterns both reach it (image_manager.ts `_getImagesForIds`).
 * Register once: the map keeps one resolver, and a second call replaces the first.
 *
 * A resolver, not a `styleimagemissing` listener: since MapLibre 6 that event fires only
 * after the tile's images have been gathered (image_manager.ts), so an image added from it
 * misses the tile that asked, which would draw without it.
 */
export function supplyMapImages(map: MLMap): void {
  map.setMissingStyleImageResolver((id) => {
    if (map.hasImage(id)) return;
    const image = parkingImageFor(id) ?? treePatternFor(id) ?? wetlandPatternFor(id) ?? cliffPatternFor(id);
    if (image) map.addImage(id, image as never, { pixelRatio: PIXEL_RATIO });
  });
}
