import type { LngLat } from 'maplibre-gl';
import { formatElevation, isMunro, type PeakProperties } from './peaks';
import { sacCssColor, type SacHit } from './sac';
import {
  AVALANCHE_TERRAIN_ONLY,
  aspectName,
  forecastServiceFor,
  slopeClassFor,
  slopeCssColor,
  SLOPE_CLASSES,
  SLOPE_FLOOR_DEG,
} from './avalanche';
import type { AvalancheCell } from '../routes/avalanche-sampler';
import type { Region } from '../regions/manifest';
import { fillReadout } from '../ui/readout';
import { gridReference } from '../location/grid-ref';
import { formatBearing, type BearingToPoint } from '../location/bearing';
import { formatDistance } from '../routes/geo';
import type { StatusCentre } from '../ui/status';
import { savePlace, type SavedPlace } from '../search/saved-places';

// The detail cards for something tapped on the map — a summit, a graded path, a bare
// point — and the summit tooltip a mouse gets before it taps. Each renders into the sheet
// body it is handed; opening the sheet is the caller's job.

type Toasts = Pick<StatusCentre, 'toast'>;

/**
 * A card's way into the planner. Planning to a summit used to be five steps — Routes, New
 * route, find it on the map, tap a start, tap the summit — from a card that had the summit
 * right there.
 */
export interface CardRoute {
  /** A route is open: this point goes on its end, and that is the only offer. */
  adding: boolean;
  /** Route here — from your location, or a start tapped on the map. Or: add to the route. */
  to(): void;
  /** A new route starting here. */
  from?(): void;
}

/** The card's route buttons, first among its actions: the one most likely to be next. */
function renderRouteActions(container: HTMLElement, route: CardRoute): void {
  const button = (label: string, className: string, onClick: () => void): HTMLButtonElement => {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = className;
    element.textContent = label;
    element.addEventListener('click', onClick);
    return element;
  };
  if (route.adding) {
    container.append(button('Add to route', 'sheet-route-to', () => route.to()));
    return;
  }
  container.append(button('Route here', 'sheet-route-to', () => route.to()));
  if (route.from) {
    const from = route.from;
    container.append(button('Route from here', 'sheet-route-from secondary', () => from()));
  }
}

/**
 * The way from you to a card's point: bearing and distance where there is a fix, and the
 * button that takes the compass there.
 */
export interface CardBearing {
  /** Null without a position fix. */
  reading: BearingToPoint | null;
  /** Open the compass, steering to this point. Called from the tap, for iOS (heading.ts). */
  follow: () => void;
}

function renderBearing(container: HTMLElement, { reading, follow }: CardBearing): void {
  const figure = document.createElement('span');
  figure.className = 'sheet-bearing-figure readout';
  if (reading) {
    figure.textContent = reading.tooClose
      ? `Within ${formatDistance(Math.max(reading.distanceM, 10))} of you`
      : `${formatBearing(reading.magnetic ?? reading.true)} ${reading.magnetic === null ? 'true' : 'magnetic'} · ${formatDistance(reading.distanceM)}`;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sheet-follow-bearing secondary';
  button.textContent = 'Follow bearing';
  button.addEventListener('click', follow);
  container.append(button);
  if (reading) container.append(figure);
}

/**
 * What the avalanche terrain artifact says about a tapped point, as the planner reads it:
 * null where no downloaded region carries the artifact, `cell: null` inside one where the
 * archive has no tile.
 */
export type AvalancheReading = Promise<{ cell: AvalancheCell | null; region: Region } | null>;

export function renderPeakSheet(
  body: HTMLElement,
  peak: PeakProperties,
  lngLat: LngLat,
  {
    status,
    avalanche,
    route,
    hint,
    bearing,
  }: {
    status: Toasts;
    avalanche?: AvalancheReading;
    route?: CardRoute;
    hint?: string | null;
    bearing?: CardBearing;
  },
): void {
  const name = peak.name?.trim() || 'Unnamed summit';
  const ele = formatElevation(peak.ele);
  const wikidata = peak.wikidata;
  const munro = isMunro(peak);

  body.innerHTML = `
    <h2></h2>
    ${munro ? `<p class="sheet-munro-badge">▲ Munro</p>` : ''}
    <p class="sheet-ele"></p>
    <p class="sheet-coords"></p>
    <p class="sheet-gridref"></p>
    ${route ? '<div class="sheet-actions sheet-route"></div>' : ''}
    ${bearing ? '<div class="sheet-actions sheet-bearing"></div>' : ''}
    <div class="sheet-actions">
      <button class="sheet-save${route ? ' secondary' : ''}" type="button">Save place</button>
      ${wikidata ? `<a class="sheet-link" target="_blank" rel="noreferrer">Wikidata</a>` : ''}
    </div>
    <div class="sheet-actions sheet-open-in"></div>
    ${avalanche ? '<div class="sheet-avalanche"></div>' : ''}
    ${hint ? '<p class="sheet-note sheet-hint"></p>' : ''}
  `;
  if (hint) body.querySelector('.sheet-hint')!.textContent = hint;
  // textContent, not interpolation: names come from OSM, which is user-editable data.
  body.querySelector('h2')!.textContent = name;
  fillReadout(body.querySelector<HTMLElement>('.sheet-ele')!, ele ?? 'Elevation unknown');
  body.querySelector('.sheet-coords')!.textContent =
    `${lngLat.lat.toFixed(5)}, ${lngLat.lng.toFixed(5)}`;
  fillGridRef(body.querySelector<HTMLElement>('.sheet-gridref')!, lngLat);
  if (wikidata) {
    const link = body.querySelector<HTMLAnchorElement>('.sheet-link')!;
    link.href = `https://www.wikidata.org/wiki/${encodeURIComponent(wikidata)}`;
  }
  renderOpenIn(body.querySelector<HTMLElement>('.sheet-open-in')!, lngLat, name);
  if (avalanche) renderAvalancheReadout(body.querySelector<HTMLElement>('.sheet-avalanche')!, avalanche);
  if (route) renderRouteActions(body.querySelector<HTMLElement>('.sheet-route')!, route);
  if (bearing) renderBearing(body.querySelector<HTMLElement>('.sheet-bearing')!, bearing);

  askForName(body.querySelector<HTMLButtonElement>('.sheet-save')!, {
    suggested: name,
    submitLabel: 'Save',
    save: (chosen) =>
      savePlace({
        name: chosen,
        lng: lngLat.lng,
        lat: lngLat.lat,
        ...(typeof peak.ele === 'number' ? { ele: peak.ele } : {}),
      })
        .then(() => status.toast(`Saved “${chosen}”`))
        .catch((err: Error) =>
          status.toast(`Could not save “${chosen}”: ${err.message}`, { kind: 'error' }),
        ),
  });
}

/**
 * Name a place before it is kept: the button gives way to a name field, filled with what
 * the card would have called it and selected, so typing replaces it and Return keeps it.
 *
 * Asked every time rather than only for a bare point. A summit's OSM name is usually
 * right, but "Ben Nevis — CMD arête start" is the kind of name worth having, and a
 * suggestion that is one tap from kept costs a summit almost nothing.
 */
function askForName(
  button: HTMLButtonElement,
  {
    suggested,
    submitLabel,
    save,
  }: { suggested: string; submitLabel: string; save(name: string): Promise<unknown> },
): void {
  button.addEventListener('click', () => {
    const row = button.closest<HTMLElement>('.sheet-actions')!;
    const form = document.createElement('form');
    form.className = 'place-name-form';
    form.innerHTML = `
      <label class="place-name-label">Name
        <input class="place-name-input" type="text" autocomplete="off" enterkeyhint="done" maxlength="120">
      </label>
      <div class="sheet-actions">
        <button class="place-name-save" type="submit"></button>
        <button class="place-name-cancel secondary" type="button">Cancel</button>
      </div>
    `;
    const input = form.querySelector<HTMLInputElement>('input')!;
    input.value = suggested;
    form.querySelector('.place-name-save')!.textContent = submitLabel;

    const close = (): void => {
      form.remove();
      row.hidden = false;
      button.focus();
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      // Emptied and kept: the suggestion, rather than a place with no name to find it by.
      const chosen = input.value.trim() || suggested;
      void save(chosen).finally(close);
    });
    form.querySelector('.place-name-cancel')!.addEventListener('click', close);
    form.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
    });

    row.hidden = true;
    row.after(form);
    input.focus();
    input.select();
  });
}

/**
 * What a tapped path's SAC grade means, in the grade's own words.
 *
 * The scale is the SAC's, so the sheet quotes what the grade demands rather than
 * paraphrasing it into "easy/hard" — the whole value of a graded scale is that T3 means
 * the same thing on every mountain.
 *
 * Only for a hit that carries a grade; the caller checks.
 */
export function renderPathSheet(body: HTMLElement, hit: SacHit & { grade: NonNullable<SacHit['grade']> }): void {
  const grade = hit.grade;
  const name = hit.properties.name?.trim();

  body.innerHTML = `
    <h2></h2>
    <p class="sheet-sac-grade"></p>
    <p class="sheet-sac-note"></p>
    <p class="sheet-note"></p>
  `;
  // textContent throughout: path names come from OSM, which is user-editable data.
  body.querySelector('h2')!.textContent = name || 'Path';

  const gradeLine = body.querySelector<HTMLElement>('.sheet-sac-grade')!;
  gradeLine.textContent = `${grade.short} · ${grade.label}`;
  gradeLine.style.color = sacCssColor(grade.grade);

  body.querySelector('.sheet-sac-note')!.textContent = grade.note;
  body.querySelector('.sheet-note')!.textContent =
    'SAC hiking scale from OpenStreetMap.';
}

/**
 * Right-click or long-press anywhere on the map to read off its coordinates — just the raw
 * lat/lng and the ground height there. There's no OSM feature behind a bare point to link
 * out to, so beyond copy and save the only way out is another maps app.
 *
 * `elevation` is a promise because it is read from a terrain archive, which can take a tile
 * fetch and decode; the sheet opens at once and fills the height in when it lands. It
 * resolves null where there is no downloaded terrain to read.
 */
export function renderCoordsSheet(
  body: HTMLElement,
  lngLat: LngLat,
  {
    status,
    elevation,
    avalanche,
    route,
    bearing,
    place,
  }: {
    status: Toasts;
    elevation: Promise<number | null>;
    avalanche?: AvalancheReading;
    route?: CardRoute;
    bearing?: CardBearing;
    /** A saved place being shown: titled with its name, which is renamed by tapping it. */
    place?: SavedPlace;
  },
): void {
  const coordsText = `${lngLat.lat.toFixed(5)}, ${lngLat.lng.toFixed(5)}`;

  body.innerHTML = `
    <h2></h2>
    ${place ? '<p class="sheet-coords"></p>' : ''}
    <p class="sheet-gridref"></p>
    <p class="sheet-ele">Reading elevation…</p>
    ${route ? '<div class="sheet-actions sheet-route"></div>' : ''}
    ${bearing ? '<div class="sheet-actions sheet-bearing"></div>' : ''}
    <div class="sheet-actions">
      <button class="sheet-copy${route ? ' secondary' : ''}" type="button">Copy</button>
      ${place ? '' : `<button class="sheet-save${route ? ' secondary' : ''}" type="button">Save place</button>`}
    </div>
    <div class="sheet-actions sheet-open-in"></div>
    ${avalanche ? '<div class="sheet-avalanche"></div>' : ''}
  `;
  const title = body.querySelector('h2')!;
  if (place) editableName(title, place, status);
  else title.textContent = coordsText;
  if (place) body.querySelector('.sheet-coords')!.textContent = coordsText;
  fillGridRef(body.querySelector<HTMLElement>('.sheet-gridref')!, lngLat);
  renderOpenIn(body.querySelector<HTMLElement>('.sheet-open-in')!, lngLat, place?.name ?? coordsText);
  if (avalanche) renderAvalancheReadout(body.querySelector<HTMLElement>('.sheet-avalanche')!, avalanche);
  if (route) renderRouteActions(body.querySelector<HTMLElement>('.sheet-route')!, route);
  if (bearing) renderBearing(body.querySelector<HTMLElement>('.sheet-bearing')!, bearing);

  // Saved with the place once known, as a summit's height is. A save tapped before the
  // read lands goes without it rather than waiting on it.
  let ele: number | undefined;
  const eleLine = body.querySelector<HTMLElement>('.sheet-ele')!;
  elevation
    .then((metres) => {
      const text = formatElevation(metres);
      if (text && metres !== null) ele = metres;
      fillReadout(eleLine, text ?? 'Elevation needs a downloaded region');
    })
    .catch((err: Error) => fillReadout(eleLine, `Could not read elevation: ${err.message}`));

  body.querySelector('.sheet-copy')!.addEventListener('click', () => {
    navigator.clipboard
      .writeText(coordsText)
      .then(() => status.toast('Copied coordinates'))
      .catch((err: Error) => status.toast(`Could not copy: ${err.message}`, { kind: 'error' }));
  });

  if (place) return;

  askForName(body.querySelector<HTMLButtonElement>('.sheet-save')!, {
    suggested: coordsText,
    submitLabel: 'Save',
    save: (chosen) =>
      savePlace({
        name: chosen,
        lng: lngLat.lng,
        lat: lngLat.lat,
        ...(ele === undefined ? {} : { ele }),
      })
        .then(() => status.toast(`Saved “${chosen}”`))
        .catch((err: Error) =>
          status.toast(`Could not save “${chosen}”: ${err.message}`, { kind: 'error' }),
        ),
  });
}

/**
 * A saved place's name as the card's title, changed by tapping it: the title turns into a
 * field holding the name, and Return or tapping away keeps the change; Escape drops it.
 *
 * Kept on the same record — id and savedAt unchanged — so the place stays where it was in
 * the list rather than jumping to the top as a new save would.
 */
function editableName(title: HTMLElement, place: SavedPlace, status: Toasts): void {
  let current = place;

  const showName = (): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'place-title';
    // textContent: a place's name is whatever was typed into it.
    button.textContent = current.name;
    button.setAttribute('aria-label', `${current.name}, rename`);
    button.addEventListener('click', edit);
    title.replaceChildren(button);
    return button;
  };

  const edit = (): void => {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'place-title-input';
    input.value = current.name;
    input.maxLength = 120;
    input.autocomplete = 'off';
    input.enterKeyHint = 'done';
    input.setAttribute('aria-label', 'Place name');

    // Return, then the blur that follows it, would otherwise save twice.
    let finished = false;
    /** @param byKey Return or Escape: focus goes back to the name, as it would to a button. */
    const finish = (keep: boolean, byKey = false): void => {
      if (finished) return;
      finished = true;
      const chosen = input.value.trim();
      const before = current;
      // Emptied, or unchanged: nothing to save, and a place is never left without a name.
      const changed = keep && chosen !== '' && chosen !== current.name;
      if (changed) current = { ...current, name: chosen };
      const button = showName();
      if (byKey) button.focus();
      if (!changed) return;
      savePlace(current).then(
        () => status.toast(`Renamed to “${chosen}”`),
        (err: Error) => {
          current = before;
          showName();
          status.toast(`Could not rename “${before.name}”: ${err.message}`, { kind: 'error' });
        },
      );
    };

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true, true);
      } else if (event.key === 'Escape') {
        // The field's Escape, not the sheet's: closing the card would lose the edit too.
        event.stopPropagation();
        finish(false, true);
      }
    });
    input.addEventListener('blur', () => finish(true));

    title.replaceChildren(input);
    input.focus();
    input.select();
  };

  showName();
}

/**
 * The point's grid reference, named by its grid — "OS NN 1667 7129", "UTM 32T 334198E
 * 5077670N" — or the line removed where there is no grid (beyond UTM's 84° N).
 */
function fillGridRef(line: HTMLElement, lngLat: LngLat): void {
  const { lng, lat } = lngLat.wrap();
  const ref = gridReference(lng, lat);
  if (!ref) {
    line.remove();
    return;
  }
  line.textContent = ref.system === 'OS National Grid' ? `OS ${ref.text}` : `UTM ${ref.text}`;
  line.title = ref.system;
}

/**
 * Links that hand a point to another maps app — https rather than a `waze://`-style scheme,
 * so each opens the app where it is installed and the service's web map where it isn't.
 *
 * The position goes as coordinates, never as a search for the name: a summit's name can
 * resolve to somewhere else entirely, and that link would look fine. `label` only names the
 * pin. Apple needs one regardless: `ll` alone centres the map and marks nothing. Its newer
 * `/place` URLs would not, but they need iOS 18.4 and this app runs from iOS 17.
 *
 * `wrap` because a tap on a repeated world copy reports a longitude past ±180 — see §2.
 */
export function openInLinks(lngLat: LngLat, label: string): { name: string; href: string }[] {
  const { lng, lat } = lngLat.wrap();
  const ll = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  return [
    {
      name: 'Google Maps',
      href: `https://www.google.com/maps/search/?${new URLSearchParams({ api: '1', query: ll })}`,
    },
    { name: 'Waze', href: `https://www.waze.com/ul?${new URLSearchParams({ ll })}` },
    { name: 'Apple Maps', href: `https://maps.apple.com/?${new URLSearchParams({ ll, q: label })}` },
  ];
}

function renderOpenIn(container: HTMLElement, lngLat: LngLat, label: string): void {
  const heading = document.createElement('span');
  heading.className = 'sheet-open-in-label';
  heading.textContent = 'Open in';

  const links = openInLinks(lngLat, label).map(({ name, href }) => {
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = name;
    link.setAttribute('aria-label', `Open in ${name}`);
    return link;
  });
  container.replaceChildren(heading, ...links);
}

/**
 * Slope and aspect at a tapped point, from the avalanche terrain layer.
 *
 * Worded per plans/avalanche-terrain.md §1: a slope angle and what that angle means for
 * release, never a danger level. Below the floor is "under 25°", not "safe" — the cell
 * stores 0 for everything it does not draw (A7), and gentle ground can sit under a steep
 * slope (A6). Every reading ends on the terrain-only line and the region's forecast.
 */
export function renderAvalancheReadout(container: HTMLElement, reading: AvalancheReading): void {
  container.innerHTML = `
    <h3>Avalanche terrain</h3>
    <p class="sheet-avalanche-slope">Reading slope…</p>
    <p class="sheet-note sheet-avalanche-caveat"></p>
    <p class="sheet-note sheet-avalanche-forecast"></p>
  `;
  const slopeLine = container.querySelector<HTMLElement>('.sheet-avalanche-slope')!;
  const caveat = container.querySelector<HTMLElement>('.sheet-avalanche-caveat')!;
  const forecast = container.querySelector<HTMLElement>('.sheet-avalanche-forecast')!;
  caveat.textContent = AVALANCHE_TERRAIN_ONLY;

  reading
    .then((result) => {
      if (!result) {
        slopeLine.textContent = 'Needs a downloaded region with avalanche terrain.';
        return;
      }
      slopeLine.textContent = slopeSentence(result.cell);
      const slopeClass = result.cell ? slopeClassFor(result.cell.slope) : null;
      if (slopeClass) {
        // A swatch rather than coloured text: the palette's pale end is a fill colour,
        // unreadable as type on a light sheet.
        const swatch = document.createElement('span');
        swatch.className = 'sheet-avalanche-swatch';
        swatch.style.background = slopeCssColor(SLOPE_CLASSES.indexOf(slopeClass));
        slopeLine.prepend(swatch);
      }

      const service = forecastServiceFor(result.region.id);
      if (service) {
        forecast.append('Get the forecast before going: ');
        const link = document.createElement('a');
        link.href = service.url;
        link.target = '_blank';
        link.rel = 'noreferrer';
        link.textContent = service.name;
        forecast.append(link, '.');
      } else {
        forecast.textContent =
          'No avalanche forecast service is listed for this region. Ask locally before going onto snow.';
      }
    })
    .catch((err: Error) => {
      slopeLine.textContent = `Could not read avalanche terrain: ${err.message}`;
    });
}

function slopeSentence(cell: AvalancheCell | null): string {
  if (!cell) return 'No slope data here.';
  const slopeClass = slopeClassFor(cell.slope);
  if (!slopeClass) return `Under ${SLOPE_FLOOR_DEG}° here.`;
  const aspect = cell.aspect === null ? null : aspectName(cell.aspect);
  const facing = aspect ? `, faces ${aspect}` : '';
  return `Slope ${cell.slope}°${facing}. ${slopeClass.note}`;
}

/**
 * Name and elevation before the click, on a mouse only.
 *
 * Touch has no hover to give — the tap sheet is its only path, and stays it. A mouse can
 * hover, and nothing here used to: free information density a touch user loses nothing
 * by not having (plans/desktop-ux-review.md C2). The caller gates it on the same "is this
 * a mouse" check `NavigationControl` already uses, rather than a second definition of it.
 */
export class PeakTooltip {
  private readonly element: HTMLElement;

  constructor(element: HTMLElement) {
    this.element = element;
  }

  show(peak: PeakProperties, point: { x: number; y: number }): void {
    const name = peak.name?.trim() || 'Unnamed summit';
    const ele = formatElevation(peak.ele);
    // Built from nodes, not innerHTML: the name is OSM data, which anyone can edit — the
    // same reason renderPeakSheet writes it with textContent.
    this.element.replaceChildren(name);
    if (ele) {
      const figure = document.createElement('span');
      figure.className = 'peak-tooltip-ele';
      fillReadout(figure, ele);
      this.element.append(' ', figure);
    }
    this.element.style.left = `${point.x}px`;
    this.element.style.top = `${point.y}px`;
    this.element.hidden = false;
  }

  hide(): void {
    this.element.hidden = true;
  }
}
