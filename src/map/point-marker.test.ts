import { describe, expect, it, vi } from 'vitest';
import type { Map as MLMap } from 'maplibre-gl';

const markers = vi.hoisted(() => [] as Array<{ options: { element: HTMLElement; anchor: string }; lngLat: [number, number]; onMap: boolean }>);

vi.mock('maplibre-gl', () => ({
  default: {
    Marker: class {
      options: { element: HTMLElement; anchor: string };
      lngLat: [number, number] = [0, 0];
      onMap = false;
      constructor(options: { element: HTMLElement; anchor: string }) {
        this.options = options;
        markers.push(this);
      }
      setLngLat(lngLat: [number, number]) {
        this.lngLat = lngLat;
        return this;
      }
      getLngLat() {
        return { lng: this.lngLat[0], lat: this.lngLat[1] };
      }
      addTo() {
        this.onMap = true;
        return this;
      }
      remove() {
        this.onMap = false;
        return this;
      }
    },
  },
}));

const { PointMarker } = await import('./point-marker');

describe('the point marker', () => {
  it('pins the point with its tip, so what is at the point stays in view', () => {
    const pin = new PointMarker({} as MLMap);
    pin.show([-5, 56.8]);

    expect(markers.at(-1)!.options.anchor).toBe('bottom');
    expect(markers.at(-1)!.onMap).toBe(true);
    expect(pin.position()).toEqual([-5, 56.8]);
    // It takes no taps of its own: the map under it still answers them.
    expect(markers.at(-1)!.options.element.className).toBe('point-marker');
  });

  it('moves the one pin to the next point rather than adding another', () => {
    const pin = new PointMarker({} as MLMap);
    const before = markers.length;
    pin.show([-5, 56.8]);
    pin.show([-4, 57]);

    expect(markers.length - before).toBe(1);
    expect(pin.position()).toEqual([-4, 57]);
  });

  it('goes when its sheet does', () => {
    const pin = new PointMarker({} as MLMap);
    pin.show([-5, 56.8]);
    const marker = markers.at(-1)!;
    pin.hide();

    expect(marker.onMap).toBe(false);
    expect(pin.position()).toBeNull();
  });
});
