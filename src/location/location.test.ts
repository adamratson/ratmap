// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MLMap } from 'maplibre-gl';

const { MarkerMock, markerInstances } = vi.hoisted(() => {
  const markerInstances: Array<{
    lngLat: unknown;
    removed: boolean;
    rotation: number;
    element: HTMLElement | null;
  }> = [];
  class MarkerMock {
    private record = {
      lngLat: null as unknown,
      removed: false,
      rotation: 0,
      element: null as HTMLElement | null,
    };
    constructor(options?: { element?: HTMLElement }) {
      this.record.element = options?.element ?? null;
      markerInstances.push(this.record);
    }
    setLngLat(lngLat: unknown): this {
      this.record.lngLat = lngLat;
      return this;
    }
    addTo(): this {
      return this;
    }
    remove(): void {
      this.record.removed = true;
    }
    getElement(): HTMLElement {
      return this.record.element ?? document.createElement('div');
    }
    setRotation(rotation: number): this {
      this.record.rotation = rotation;
      return this;
    }
  }
  return { MarkerMock, markerInstances };
});

vi.mock('maplibre-gl', () => ({ Marker: MarkerMock }));

const { LocationController, LOCATE_ZOOM } = await import('./location');

function fakeMap(zoom = 6) {
  return {
    easeTo: vi.fn(),
    flyTo: vi.fn(),
    getZoom: vi.fn().mockReturnValue(zoom),
    addSource: vi.fn(),
    addLayer: vi.fn(),
    getSource: vi.fn().mockReturnValue(undefined),
    getLayer: vi.fn().mockReturnValue(undefined),
    removeSource: vi.fn(),
    removeLayer: vi.fn(),
    isStyleLoaded: vi.fn().mockReturnValue(true),
    on: vi.fn(),
  } as unknown as MLMap;
}

/**
 * A map that keeps the sources it is given, can be put mid style-load, and fires
 * `styledata`: enough to follow the accuracy halo across fixes and style swaps.
 */
function styleMap() {
  const sources = new Map<string, { type: 'geojson'; setData: ReturnType<typeof vi.fn> }>();
  const listeners: Array<() => void> = [];
  const state = { styleLoaded: true, tilesLoading: false };
  const map = {
    ...fakeMap(),
    addSource: vi.fn((id: string) => {
      if (!state.styleLoaded) throw new Error('Style is not done loading.');
      sources.set(id, { type: 'geojson', setData: vi.fn() });
    }),
    getSource: vi.fn((id: string) => sources.get(id)),
    // MapLibre's own answer: false while any tile is still loading.
    isStyleLoaded: vi.fn(() => state.styleLoaded && !state.tilesLoading),
    on: vi.fn((event: string, cb: () => void) => {
      if (event === 'styledata') listeners.push(cb);
    }),
  } as unknown as MLMap;
  return {
    map,
    state,
    sources,
    /** A replacement style lands: the old one's sources are gone. */
    async swapStyle() {
      sources.clear();
      state.styleLoaded = true;
      for (const cb of listeners) cb();
      await Promise.resolve();
    },
  };
}

function haloCentre(source: { setData: ReturnType<typeof vi.fn> }): unknown {
  return source.setData.mock.lastCall?.[0].features[0].geometry.coordinates;
}

function position(lat = 56.8, lng = -4.5, accuracy = 20): GeolocationPosition {
  return {
    coords: { latitude: lat, longitude: lng, accuracy },
    timestamp: Date.now(),
  } as GeolocationPosition;
}

function stubGeolocation() {
  const callbacks: {
    success?: PositionCallback;
    error?: PositionErrorCallback;
  } = {};
  const clearWatch = vi.fn();
  const watchPosition = vi.fn((success: PositionCallback, error: PositionErrorCallback) => {
    callbacks.success = success;
    callbacks.error = error;
    return 42;
  });
  Object.defineProperty(navigator, 'geolocation', {
    value: { watchPosition, clearWatch },
    configurable: true,
  });
  return { callbacks, watchPosition, clearWatch };
}

beforeEach(() => {
  markerInstances.length = 0;
});

describe('LocationController', () => {
  it('reports unavailable rather than throwing when geolocation is missing', () => {
    Object.defineProperty(navigator, 'geolocation', { value: undefined, configurable: true });
    const onStateChange = vi.fn();

    new LocationController({ map: fakeMap(), onStateChange }).start();

    expect(onStateChange.mock.lastCall?.[0]).toMatchObject({ status: 'unavailable' });
  });

  it('tracks position, renders a dot, and follows the fix', () => {
    const { callbacks } = stubGeolocation();
    const map = fakeMap();
    const controller = new LocationController({ map });

    controller.start();
    expect(controller.getState().status).toBe('locating');

    callbacks.success!(position());

    expect(controller.getState().status).toBe('tracking');
    expect(markerInstances).toHaveLength(1);
    expect(map.flyTo).toHaveBeenCalledWith(
      expect.objectContaining({ center: [-4.5, 56.8] }),
    );

    // Later fixes only recentre.
    callbacks.success!(position(56.9, -4.4));
    expect(map.easeTo).toHaveBeenCalledWith(
      expect.objectContaining({ center: [-4.4, 56.9] }),
    );
  });

  it('zooms in to a close-up on the first fix after the button, and only then', () => {
    const { callbacks } = stubGeolocation();
    const map = fakeMap(6);
    const controller = new LocationController({ map });
    controller.start();
    callbacks.success!(position());

    expect(map.flyTo).toHaveBeenCalledTimes(1);
    expect(map.flyTo).toHaveBeenCalledWith(expect.objectContaining({ zoom: LOCATE_ZOOM }));

    // A follow that kept resetting the zoom would undo every pinch.
    callbacks.success!(position(56.9, -4.4));
    expect(map.flyTo).toHaveBeenCalledTimes(1);
    expect(map.easeTo).not.toHaveBeenCalledWith(expect.objectContaining({ zoom: expect.anything() }));
  });

  it('never zooms out someone already closer than the close-up', () => {
    const { callbacks } = stubGeolocation();
    const map = fakeMap(17);
    new LocationController({ map }).start();
    callbacks.success!(position());

    expect(map.flyTo).toHaveBeenCalledWith(expect.objectContaining({ zoom: 17 }));
  });

  it('zooms in again when the button is pressed again with a fix in hand', () => {
    const { callbacks } = stubGeolocation();
    const map = fakeMap(6);
    const controller = new LocationController({ map });
    controller.start();
    callbacks.success!(position());
    controller.cancelFollow();

    controller.start();
    expect(map.flyTo).toHaveBeenCalledTimes(2);
  });

  it('leaves the camera alone if the user pans before the first fix arrives', () => {
    const { callbacks } = stubGeolocation();
    const map = fakeMap(6);
    const controller = new LocationController({ map });
    controller.start();
    controller.cancelFollow();
    callbacks.success!(position());

    expect(map.flyTo).not.toHaveBeenCalled();
    expect(map.easeTo).not.toHaveBeenCalled();
  });

  it('reuses one marker across fixes instead of stacking new ones', () => {
    const { callbacks } = stubGeolocation();
    const controller = new LocationController({ map: fakeMap() });
    controller.start();

    callbacks.success!(position(56.8, -4.5));
    callbacks.success!(position(56.9, -4.4));

    expect(markerInstances).toHaveLength(1);
    expect(markerInstances[0].lngLat).toEqual([-4.4, 56.9]);
  });

  it('stops recentring after the user pans, but keeps the dot live', () => {
    const { callbacks } = stubGeolocation();
    const map = fakeMap();
    const controller = new LocationController({ map });
    controller.start();
    callbacks.success!(position());
    vi.mocked(map.easeTo).mockClear();

    controller.cancelFollow();
    callbacks.success!(position(57.0, -4.0));

    expect(controller.isFollowing()).toBe(false);
    // Dot still updates...
    expect(markerInstances[0].lngLat).toEqual([-4.0, 57.0]);
    // ...but the camera is left where the user put it.
    expect(map.easeTo).not.toHaveBeenCalled();
  });

  it('does not register a second watch when start() is called again', () => {
    const { watchPosition, callbacks } = stubGeolocation();
    const controller = new LocationController({ map: fakeMap() });

    controller.start();
    callbacks.success!(position());
    controller.start();

    expect(watchPosition).toHaveBeenCalledTimes(1);
    expect(controller.isFollowing()).toBe(true);
  });

  it('clears the watch and removes the dot on stop', () => {
    const { clearWatch, callbacks } = stubGeolocation();
    const controller = new LocationController({ map: fakeMap() });
    controller.start();
    callbacks.success!(position());

    controller.stop();

    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(markerInstances[0].removed).toBe(true);
    expect(controller.getState().status).toBe('idle');
  });

  it('surfaces permission denial distinctly from other failures', () => {
    const { callbacks } = stubGeolocation();
    const controller = new LocationController({ map: fakeMap() });
    controller.start();

    callbacks.error!({ code: 1, PERMISSION_DENIED: 1, message: 'nope' } as GeolocationPositionError);

    expect(controller.getState().status).toBe('denied');
  });

  it('reports non-permission errors as unavailable with the underlying message', () => {
    const { callbacks } = stubGeolocation();
    const controller = new LocationController({ map: fakeMap() });
    controller.start();

    callbacks.error!({
      code: 2,
      PERMISSION_DENIED: 1,
      message: 'no signal',
    } as GeolocationPositionError);

    expect(controller.getState()).toMatchObject({ status: 'unavailable', message: 'no signal' });
  });
});

describe('LocationController heading', () => {
  it('shows the cone only once there is a heading to show', () => {
    const { callbacks } = stubGeolocation();
    const controller = new LocationController({ map: fakeMap() });
    controller.start();
    callbacks.success!(position());

    const element = markerInstances[0].element as HTMLElement;
    expect(element.classList.contains('has-heading')).toBe(false);

    controller.setHeading(45);
    expect(element.classList.contains('has-heading')).toBe(true);
    expect(markerInstances[0].rotation).toBe(45);

    // The compass dropping out must take the arrow with it rather than freezing it
    // pointing wherever it last was.
    controller.setHeading(null);
    expect(element.classList.contains('has-heading')).toBe(false);
  });

  it('applies a heading that arrived before the first fix', () => {
    // The compass answers faster than the GPS does, so the first reading routinely lands
    // before there is a marker to put it on.
    const { callbacks } = stubGeolocation();
    const controller = new LocationController({ map: fakeMap() });
    controller.start();
    controller.setHeading(90);

    callbacks.success!(position());

    expect(markerInstances[0].rotation).toBe(90);
    expect((markerInstances[0].element as HTMLElement).classList.contains('has-heading')).toBe(
      true,
    );
  });
});

describe('LocationController accuracy halo', () => {
  it('moves with the dot while tiles are still loading', () => {
    const { callbacks } = stubGeolocation();
    const { map, state, sources } = styleMap();
    new LocationController({ map }).start();
    callbacks.success!(position(56.8, -4.5));
    expect(sources.has('user-location-accuracy')).toBe(true);

    // Each fix recentres the map, so the next one usually lands with tiles in flight.
    state.tilesLoading = true;
    callbacks.success!(position(56.9, -4.4));

    expect(markerInstances[0].lngLat).toEqual([-4.4, 56.9]);
    expect(haloCentre(sources.get('user-location-accuracy')!)).toEqual([-4.4, 56.9]);
  });

  it('comes back after a style swap without waiting for the next fix', async () => {
    const { callbacks } = stubGeolocation();
    const { map, state, sources, swapStyle } = styleMap();
    new LocationController({ map }).start();

    // The first fix arrives while the style is still loading: nothing to add it to yet.
    state.styleLoaded = false;
    callbacks.success!(position(56.8, -4.5, 30));
    expect(sources.size).toBe(0);

    await swapStyle();

    expect(sources.has('user-location-accuracy')).toBe(true);
    expect(map.addLayer).toHaveBeenCalledTimes(1);
  });

  it('drops the old halo when a fix has no usable accuracy', () => {
    const { callbacks } = stubGeolocation();
    const { map } = styleMap();
    (map.getLayer as ReturnType<typeof vi.fn>).mockReturnValue({});
    new LocationController({ map }).start();
    callbacks.success!(position(56.8, -4.5, 20));
    callbacks.success!(position(56.9, -4.4, Number.NaN));

    expect(map.removeSource).toHaveBeenCalledWith('user-location-accuracy');
  });
});
