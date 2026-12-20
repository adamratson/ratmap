import * as maplibregl from 'maplibre-gl';
import type { Map as MLMap } from 'maplibre-gl';

/**
 * The map's half of reading the elevation profile: a dot on the route where the pointer
 * is on the chart, so "that steep bit" can be found on the ground.
 *
 * Ink, not the position orange: orange on the map means "you are here" (style.css
 * --position), and this is somewhere else on the route.
 */
export class ScrubMarker {
  private readonly map: MLMap;
  private marker: maplibregl.Marker | null = null;

  constructor(map: MLMap) {
    this.map = map;
  }

  show(lngLat: [number, number]): void {
    if (!this.marker) {
      const element = document.createElement('div');
      element.className = 'profile-scrub-marker';
      element.setAttribute('aria-hidden', 'true');
      this.marker = new maplibregl.Marker({ element }).setLngLat(lngLat).addTo(this.map);
      return;
    }
    this.marker.setLngLat(lngLat);
  }

  hide(): void {
    this.marker?.remove();
    this.marker = null;
  }
}
