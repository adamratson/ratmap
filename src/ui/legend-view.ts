import type { MapInk } from '../map/flavor';
import { SAC_GRADES, sacCssColor } from '../overlays/sac';
import { TERRAIN_FEATURE_KINDS, terrainSwatch } from '../overlays/terrain-features';
import { woodlandSwatch } from '../map/woodland';
import { wetlandSwatch } from '../map/wetland';
import { cliffSwatch } from '../map/cliffs';
import { LANDMARK_KINDS, landmarkSwatch } from '../overlays/landmarks';
import { HUTS_WATER_LEGEND, hutsWaterSwatch } from '../overlays/huts-water';
import { ROUTES_LEGEND, routeSwatch } from '../overlays/routes';
import { peakSwatch } from '../overlays/peaks';
import { DETAIL_LEGEND } from '../overlays/detail';
import { AVALANCHE_TERRAIN_ONLY, SLOPE_CLASSES, slopeCssColor } from '../overlays/avalanche';
import { compassAdvice, describeDeclination, magneticField, magneticModel } from '../location/declination';

// The map legend: every symbol the map draws, in the colours it draws them.

/** One legend entry: a swatch (SVG, matched to the real map colours) plus a label and note. */
export function legendRow(swatch: string, label: string, note: string): string {
  return `
    <div class="legend-row">
      <div class="legend-swatch">${swatch}</div>
      <div class="legend-row-text">
        <span class="legend-row-label">${label}</span>
        <span class="legend-row-note">${note}</span>
      </div>
    </div>
  `;
}

/**
 * A plain line swatch, optionally cased the way paths and routes are on the map — in the
 * casing colour passed, since that is white by day and graphite at night (mapInk()).
 */
export function lineSwatch(
  color: string,
  width: number,
  {
    dash,
    casing: casingColor,
    cap = 'round',
  }: { dash?: string; casing?: string; cap?: 'round' | 'butt' } = {},
): string {
  const casing = casingColor
    ? `<line x1="3" y1="12" x2="37" y2="12" stroke="${casingColor}" stroke-width="${width + 3}" stroke-linecap="round"/>`
    : '';
  const dashAttr = dash ? ` stroke-dasharray="${dash}"` : '';
  return (
    `<svg viewBox="0 0 40 24">${casing}` +
    `<line x1="3" y1="12" x2="37" y2="12" stroke="${color}" stroke-width="${width}"${dashAttr} stroke-linecap="${cap}"/></svg>`
  );
}

/** Where the map is looking, for the one legend entry that depends on it. */
export interface LegendPlace {
  lat: number;
  lng: number;
  now?: Date;
}

/**
 * Magnetic north at the map centre, today: the note a paper map prints in its margin,
 * worked out for wherever this map is looking (src/location/declination.ts).
 */
export function magneticNote({ lat, lng, now = new Date() }: LegendPlace): string {
  const field = magneticField(lat, lng, now);
  if (!field) {
    const { validUntil } = magneticModel();
    return now >= validUntil
      ? `The magnetic model in this version of ratmap ran out on ${validUntil.toLocaleDateString('en-GB', {
          dateStyle: 'long',
          timeZone: 'UTC',
        })}. Update the app for current values.`
      : 'Not available here.';
  }
  const advice = compassAdvice(field);
  return `At the map centre, today. The map is drawn to true north. ${describeDeclination(field)}${
    advice ? ` ${advice}` : ''
  }`;
}

/**
 * Fill `body` with the legend, drawn in `ink` — the theme showing now. `place` is the map
 * centre, for magnetic north; without it that section is left out.
 */
export function renderLegend(body: HTMLElement, ink: MapInk, place?: LegendPlace): void {
  // The swatches read the same inks the map layers do, for the theme showing now. A
  // hardcoded swatch is how the legend drifted from the map last time: violet summits
  // and a blue route, long after the map had moved on.
  body.innerHTML = `
    <div class="legend-section">
      <h3>Summits</h3>
      ${legendRow(
        peakSwatch(ink),
        'Summit',
        'Less prominent summits appear as you zoom in.',
      )}
    </div>

    <div class="legend-section">
      <h3>Paths</h3>
      ${legendRow(
        lineSwatch(ink.pathLine, 2, { dash: '4 3', casing: ink.pathCasing, cap: 'butt' }),
        'Footpath',
        'Dashed. In downloaded regions, from zoom 12.',
      )}
      ${legendRow(
        lineSwatch(ink.pathLine, 1.5, { casing: ink.pathCasing, cap: 'butt' }),
        'Track',
        'Solid, and thinner than a footpath. Vehicle-width.',
      )}
      ${legendRow(
        `<svg viewBox="0 0 40 24"><rect x="13" y="5" width="14" height="14" rx="3" fill="${ink.parkingFill}" stroke="${ink.parkingRim}" stroke-width="1.5"/><text x="20" y="16.2" font-size="10" font-weight="600" fill="${ink.parkingGlyph}" text-anchor="middle">P</text></svg>`,
        'Car park',
        'From zoom 13 in downloaded regions, named from 15.',
      )}
    </div>

    <div class="legend-section">
      <h3>Walking routes</h3>
      <p class="legend-note">
        A tint around the path, so a waymarked route can be followed through junctions.
        Named along the route. In downloaded regions, from OpenStreetMap: national,
        regional and international routes only. Local walks are left out, because
        OpenStreetMap does not say which are waymarked.
      </p>
      ${legendRow(routeSwatch(ink), ROUTES_LEGEND.label, ROUTES_LEGEND.note)}
    </div>

    <div class="legend-section">
      <h3>Path grade (SAC)</h3>
      <p class="legend-note">
        Swiss Alpine Club T1–T6 scale, from OpenStreetMap. Labelled from zoom 14. Most
        paths are ungraded.
      </p>
      ${SAC_GRADES.map((entry) =>
        legendRow(
          lineSwatch(sacCssColor(entry.grade), 7, { cap: 'butt' }),
          `${entry.short} · ${entry.label}`,
          entry.note,
        ),
      ).join('')}
    </div>

    <div class="legend-section">
      <h3>Relief</h3>
      ${legendRow(
        `<svg viewBox="0 0 40 24"><path d="M3,17 C14,17 12,7 23,7 S34,15 37,9" fill="none" stroke="${ink.contour}" stroke-width="1.2"/></svg>`,
        'Contour line',
        '10 m interval, where a region is fully downloaded.',
      )}
      ${legendRow(
        `<svg viewBox="0 0 40 24"><path d="M3,17 C14,17 12,7 23,7 S34,15 37,9" fill="none" stroke="${ink.contourIndex}" stroke-width="1.8"/><text x="21" y="6.5" font-size="6.5" fill="${ink.contourLabel}" text-anchor="middle">620</text></svg>`,
        'Index contour',
        'Every 50 m, heavier and labelled.',
      )}
      ${legendRow(
        cliffSwatch(ink),
        'Cliff',
        'From zoom 13. The teeth hang down the drop, as mapped in OpenStreetMap.',
      )}
      ${legendRow(
        '<div class="legend-hillshade-swatch"></div>',
        'Hillshade',
        'Shaded relief in downloaded regions. Fades out at close zoom.',
      )}
    </div>

    <div class="legend-section">
      <h3>Ground surface</h3>
      <p class="legend-note">
        Ground surface from OpenStreetMap. Coverage is partial.
      </p>
      ${TERRAIN_FEATURE_KINDS.map((entry) =>
        legendRow(
          terrainSwatch(entry.kind === 'stone' ? 'rock' : entry.kind, ink),
          entry.label,
          entry.note,
        ),
      ).join('')}
      ${legendRow(
        woodlandSwatch(ink),
        'Woodland',
        'Trees from zoom 14. Natural woods and plantations alike.',
      )}
      ${legendRow(
        wetlandSwatch(ink),
        'Bog or marsh',
        'Wet ground, from zoom 13. Coverage is partial: no symbol does not mean dry.',
      )}
    </div>

    <div class="legend-section">
      <h3>Landmarks</h3>
      <p class="legend-note">
        From zoom 13 in downloaded regions, named from 15. OpenStreetMap coverage is
        partial.
      </p>
      ${LANDMARK_KINDS.map((entry) => legendRow(landmarkSwatch(entry.icon, ink), entry.label, entry.note)).join('')}
    </div>

    <div class="legend-section">
      <h3>Huts, camping and water</h3>
      <p class="legend-note">
        From zoom 13 in downloaded regions, named from 15. OpenStreetMap coverage is
        partial, and a symbol is not a promise: check before relying on one.
      </p>
      ${HUTS_WATER_LEGEND.map((entry) => legendRow(hutsWaterSwatch(entry.icon, ink), entry.label, entry.note)).join('')}
    </div>

    <div class="legend-section">
      <h3>Field detail</h3>
      <p class="legend-note">
        In downloaded regions. OpenStreetMap coverage is partial.
      </p>
      ${DETAIL_LEGEND.map((entry) => legendRow(entry.swatch(ink), entry.label, entry.note)).join('')}
    </div>

    <div class="legend-section">
      <h3>Avalanche terrain</h3>
      <p class="legend-note">
        Off by default. Slope steepness from downloaded elevation data. Press and hold
        (or right-click) for the slope at a point. ${AVALANCHE_TERRAIN_ONLY}
      </p>
      ${SLOPE_CLASSES.map((entry) =>
        legendRow(
          `<svg viewBox="0 0 40 24"><rect x="3" y="5" width="34" height="14" rx="2" fill="${slopeCssColor(
            SLOPE_CLASSES.indexOf(entry),
          )}" fill-opacity="0.75"/></svg>`,
          entry.label,
          entry.note,
        ),
      ).join('')}
    </div>

    <div class="legend-section">
      <h3>Routes</h3>
      ${legendRow(
        lineSwatch(ink.routeLine, 3.5, { casing: ink.routeCasing }),
        'Route',
        'Planned or saved route, following paths where possible.',
      )}
      ${legendRow(
        lineSwatch(ink.routeStraight, 3.5, { dash: '5 4', casing: ink.routeCasing, cap: 'butt' }),
        'Straight leg',
        'Straight line, not a path. Drawn with snap to paths off, or where no path connects the waypoints.',
      )}
      ${legendRow(
        lineSwatch(ink.offRoute, 2, { dash: '3 3' }),
        'Off-route',
        'The way back to the route while following.',
      )}
    </div>

    ${
      place
        ? `<div class="legend-section">
      <h3>Magnetic north</h3>
      <p class="legend-note legend-magnetic">${magneticNote(place)}</p>
    </div>`
        : ''
    }

    <div class="legend-section">
      <h3>Offline coverage</h3>
      ${legendRow(
        '<svg viewBox="0 0 40 24"><rect x="3" y="4" width="34" height="16" rx="2" fill="#15803d" fill-opacity="0.12" stroke="#15803d" stroke-width="1.5"/></svg>',
        'Downloaded region',
        'Full detail, works offline.',
      )}
      ${legendRow(
        '<svg viewBox="0 0 40 24"><rect x="3" y="4" width="34" height="16" rx="2" fill="#2563eb" fill-opacity="0.08" stroke="#2563eb" stroke-width="1.5" stroke-dasharray="3 3"/></svg>',
        'Available to download',
        'Outlined below full detail zoom.',
      )}
    </div>
  `;
}
