import * as maplibregl from 'maplibre-gl';
import type { Map as MLMap } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import { insetOffset, NO_INSET, type ViewInset } from '../map/view-inset';

// Foreground-only location. §7: there is no background geolocation on any platform — not
// iOS, not Android — so this deliberately makes no attempt at track recording. The UI must
// say so rather than implying a capability that does not exist.

export type LocationState =
  | { status: 'idle' }
  | { status: 'locating' }
  | { status: 'tracking'; position: GeolocationPosition }
  | { status: 'denied' }
  | { status: 'unavailable'; message: string };

export interface LocationControllerOptions {
  map: MLMap;
  onStateChange?(state: LocationState): void;
  /** The user tapped their own position dot — usually to read off its coordinates. */
  onDotClick?(position: GeolocationPosition): void;
  /** What covers the map, so the dot is centred in what is left of it. */
  viewInset?: () => ViewInset;
}

/**
 * How close the locate button brings the map: hiking zoom, where the paths, contours and
 * buildings around you are readable. Only ever zooms in — someone already closer than
 * this chose to be.
 */
export const LOCATE_ZOOM = 15;

export class LocationController {
  private readonly map: MLMap;
  private readonly onStateChange?: (state: LocationState) => void;
  private readonly onDotClick?: (position: GeolocationPosition) => void;
  private readonly viewInset: () => ViewInset;
  private watchId: number | null = null;
  private marker: maplibregl.Marker | null = null;
  private accuracyCircleId = 'user-location-accuracy';
  /** Degrees clockwise from true north, or null when the compass has nothing to say. */
  private heading: number | null = null;
  /** When true the camera recentres on each fix; any user pan cancels it. */
  private follow = false;
  /**
   * Set by {@link start}: the next centring also zooms in to {@link LOCATE_ZOOM}. Once,
   * not on every fix — a follow that kept resetting the zoom would undo every pinch.
   */
  private zoomIn = false;
  private state: LocationState = { status: 'idle' };
  /** The fix behind the dot right now, for `onDotClick` to hand back on tap. */
  private lastPosition: GeolocationPosition | null = null;

  constructor(options: LocationControllerOptions) {
    this.map = options.map;
    this.onStateChange = options.onStateChange;
    this.onDotClick = options.onDotClick;
    this.viewInset = options.viewInset ?? (() => NO_INSET);
    // Deferred past the other `styledata` listeners so that after a theme switch the halo
    // goes back on top of the app's layers (main.ts reinstalls them on that same event),
    // where it was before, not underneath the overlays.
    this.map.on('styledata', () => queueMicrotask(this.restoreAccuracyCircle));
  }

  getState(): LocationState {
    return this.state;
  }

  isFollowing(): boolean {
    return this.follow;
  }

  /** Begin watching. Safe to call repeatedly — re-centres instead of stacking watches. */
  start(): void {
    if (!navigator.geolocation) {
      this.setState({ status: 'unavailable', message: 'Geolocation unsupported on this device' });
      return;
    }

    this.follow = true;
    this.zoomIn = true;
    if (this.watchId !== null) {
      // Already watching: just recentre on the last known fix.
      if (this.state.status === 'tracking') this.centreOn(this.state.position);
      this.onStateChange?.(this.state);
      return;
    }

    this.setState({ status: 'locating' });
    this.watchId = navigator.geolocation.watchPosition(
      (position) => this.handlePosition(position),
      (error) => this.handleError(error),
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );
  }

  /**
   * Start watching without the camera following: the dot appears and fixes flow, and the
   * map stays where the person put it. For the planner's "from my location", which wants
   * a position, not to be flown across the map to it. Already watching, it does nothing.
   */
  watch(): void {
    if (this.watchId !== null) return;
    if (!navigator.geolocation) {
      this.setState({ status: 'unavailable', message: 'Geolocation unsupported on this device' });
      return;
    }
    this.setState({ status: 'locating' });
    this.watchId = navigator.geolocation.watchPosition(
      (position) => this.handlePosition(position),
      (error) => this.handleError(error),
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );
  }

  stop(): void {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    this.follow = false;
    this.zoomIn = false;
    this.marker?.remove();
    this.marker = null;
    this.heading = null;
    this.lastPosition = null;
    this.removeAccuracyCircle();
    this.setState({ status: 'idle' });
  }

  /**
   * Point the dot's cone. Null hides it.
   *
   * Rendered as a marker rotation with `rotationAlignment: 'map'`, so the cone keeps
   * pointing at the real bearing when the map itself is rotated — otherwise turning the
   * map would swing the arrow with it and quietly make it wrong.
   */
  setHeading(heading: number | null): void {
    this.heading = heading;
    if (!this.marker) return;
    this.marker.getElement().classList.toggle('has-heading', heading !== null);
    this.marker.setRotation(heading ?? 0);
  }

  /** Stop recentring but keep the dot live — what a user pan should do. */
  cancelFollow(): void {
    if (!this.follow) return;
    this.follow = false;
    // A pan while the first fix is still coming means "leave the camera alone".
    this.zoomIn = false;
    this.onStateChange?.(this.state);
  }

  private handlePosition(position: GeolocationPosition): void {
    this.lastPosition = position;
    this.setState({ status: 'tracking', position });
    this.renderMarker(position);
    if (this.follow) this.centreOn(position);
  }

  private handleError(error: GeolocationPositionError): void {
    if (error.code === error.PERMISSION_DENIED) {
      this.setState({ status: 'denied' });
      // Keep the watch registered: on some browsers permission can be granted later
      // without a reload, and re-registering would prompt again.
      return;
    }
    this.setState({ status: 'unavailable', message: error.message || 'Position unavailable' });
  }

  private centreOn(position: GeolocationPosition): void {
    const center: [number, number] = [position.coords.longitude, position.coords.latitude];
    // In the middle of the map the sheet leaves showing, not under the sheet.
    const offset = insetOffset(this.viewInset());
    if (this.zoomIn) {
      this.zoomIn = false;
      // flyTo rather than easeTo: from the country view this is a jump of nine zoom
      // levels, and easing straight across that is a blur. Capped so a far-away fix does
      // not turn into a long tour.
      this.map.flyTo({
        center,
        zoom: Math.max(this.map.getZoom(), LOCATE_ZOOM),
        offset,
        maxDuration: 2000,
      });
      return;
    }
    this.map.easeTo({ center, offset, duration: 500 });
  }

  private renderMarker(position: GeolocationPosition): void {
    const lngLat: [number, number] = [position.coords.longitude, position.coords.latitude];

    if (!this.marker) {
      const el = document.createElement('div');
      el.className = 'user-dot';
      // The cone is a child rather than a pseudo-element so it can be hidden
      // independently of the dot, which is always meaningful even when the compass is not.
      el.innerHTML = '<span class="user-dot-cone" aria-hidden="true"></span>';
      // A marker element sits outside the map canvas, so this never reaches — and is never
      // mistaken for — a click on the map underneath it.
      el.addEventListener('click', (event) => {
        event.stopPropagation();
        if (this.lastPosition) this.onDotClick?.(this.lastPosition);
      });
      this.marker = new maplibregl.Marker({ element: el, rotationAlignment: 'map' })
        .setLngLat(lngLat)
        .addTo(this.map);
      this.setHeading(this.heading);
    } else {
      this.marker.setLngLat(lngLat);
    }

    this.renderAccuracyCircle(lngLat, position.coords.accuracy);
  }

  /**
   * Put the halo back after the style it lived in was replaced (a theme switch drops every
   * source the app added), or after a fix that came before the style could take one.
   * Without this the dot comes straight back and the halo waits for the next fix.
   */
  private readonly restoreAccuracyCircle = (): void => {
    if (!this.lastPosition || this.map.getSource(this.accuracyCircleId)) return;
    const { longitude, latitude, accuracy } = this.lastPosition.coords;
    this.renderAccuracyCircle([longitude, latitude], accuracy);
  };

  /**
   * Accuracy halo as a GeoJSON circle. Drawn in metres via circle-radius stops so it
   * stays geographically honest across zooms — a fixed pixel radius would imply far
   * better precision than the fix actually has when zoomed in.
   */
  private renderAccuracyCircle(lngLat: [number, number], accuracyM: number): void {
    if (!Number.isFinite(accuracyM) || accuracyM <= 0) {
      // A fix with no usable accuracy must not leave the last one's halo behind, drawn
      // somewhere the dot no longer is.
      this.removeAccuracyCircle();
      return;
    }

    const data: FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: lngLat },
          properties: { accuracy: accuracyM },
        },
      ],
    };

    // Moving the halo is not gated on isStyleLoaded(): that is false whenever any tile is
    // still loading — which it is just after each fix's recentre — so gating on it left
    // the halo behind while the dot (a DOM marker, never gated) moved on.
    const existing = this.map.getSource(this.accuracyCircleId);
    if (existing && existing.type === 'geojson') {
      (existing as maplibregl.GeoJSONSource).setData(data);
      return;
    }

    // Adding one does need the style itself in place (not its tiles) — MapLibre throws
    // until it is, mid theme switch for one. The `styledata` that ends that wait runs
    // restoreAccuracyCircle, which comes back here.
    try {
      this.map.addSource(this.accuracyCircleId, { type: 'geojson', data });
    } catch {
      return;
    }
    this.map.addLayer({
      id: this.accuracyCircleId,
      type: 'circle',
      source: this.accuracyCircleId,
      paint: {
        // The position orange (--position in style.css): the accuracy halo belongs to
        // the "you are here" dot, so it takes its colour — a literal, since MapLibre
        // paint cannot read a CSS variable.
        'circle-color': '#ff5a1f',
        'circle-opacity': 0.12,
        'circle-stroke-color': '#ff5a1f',
        'circle-stroke-opacity': 0.35,
        'circle-stroke-width': 1,
        // metres -> pixels: 156543 * cos(lat) / 2^zoom m-per-pixel at the equator.
        // Approximated with zoom stops; exact enough for an accuracy halo.
        'circle-radius': [
          'interpolate',
          ['exponential', 2],
          ['zoom'],
          0,
          0,
          20,
          ['/', ['get', 'accuracy'], 0.15],
        ],
      },
    });
  }

  private removeAccuracyCircle(): void {
    if (this.map.getLayer(this.accuracyCircleId)) this.map.removeLayer(this.accuracyCircleId);
    if (this.map.getSource(this.accuracyCircleId)) this.map.removeSource(this.accuracyCircleId);
  }

  private setState(state: LocationState): void {
    this.state = state;
    this.onStateChange?.(state);
  }
}
