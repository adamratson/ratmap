import * as maplibregl from 'maplibre-gl';
import type { Map as MLMap } from 'maplibre-gl';

// The point a coordinates sheet is about: a long-press, a right-click or a searched grid
// reference. Without a mark the sheet named a spot nobody could see on the map
// (2026-11-29). Not your own position: the location dot already marks that.
//
// A pin, its tip on the point: unlike a dot centred on it, it leaves what is at the point
// in view (a path junction, a cairn), and it is neither a route waypoint (a
// numbered circle) nor the location dot. In the page's text ink on its raised surface, so
// it is dark on the day map and light on the night one. It takes no taps: the map under it
// still answers them.

const PIN_SVG =
  '<svg viewBox="0 0 24 34" width="24" height="34" aria-hidden="true">' +
  '<path d="M12 33C12 33 2 20.5 2 12a10 10 0 0 1 20 0c0 8.5-10 21-10 21z" fill="var(--text)" stroke="var(--surface-raised)" stroke-width="2"/>' +
  '<circle cx="12" cy="12" r="3.6" fill="var(--surface-raised)"/>' +
  '</svg>';

export class PointMarker {
  private readonly map: MLMap;
  private marker: maplibregl.Marker | null = null;

  constructor(map: MLMap) {
    this.map = map;
  }

  /** Mark this point, moving the pin there if it is already up. */
  show(lngLat: [number, number]): void {
    if (!this.marker) {
      const element = document.createElement('div');
      element.className = 'point-marker';
      element.innerHTML = PIN_SVG;
      this.marker = new maplibregl.Marker({ element, anchor: 'bottom' });
    }
    this.marker.setLngLat(lngLat).addTo(this.map);
  }

  hide(): void {
    this.marker?.remove();
    this.marker = null;
  }

  /** Whether the pin is up, and where. */
  position(): [number, number] | null {
    if (!this.marker) return null;
    const { lng, lat } = this.marker.getLngLat();
    return [lng, lat];
  }
}
