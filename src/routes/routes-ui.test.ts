import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderRoutePanel, renderRouteStrip, renderRoutesSheet } from './routes-ui';
import { DEFAULT_PACE_S_PER_KM, setPaceSetting, type Activity } from './activity';
import { summariseAvalancheTerrain } from './avalanche-sampler';
import { pathLengthMetres } from './geo';
import type { LngLat } from './geo';

const avalancheLayerOn = vi.hoisted(() => ({ value: false }));
vi.mock('../map/layers', () => ({ isLayerVisible: () => avalancheLayerOn.value }));

vi.mock('./route-store', async (importOriginal) => ({
  duplicateOf: (await importOriginal<typeof import('./route-store')>()).duplicateOf,
  deleteRoute: vi.fn(async () => {}),
  listRoutes: vi.fn(async () => []),
  saveRoute: vi.fn(),
}));

// jsdom has no <dialog> behaviour. What matters here is what goes in it.
HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
  this.open = false;
  this.dispatchEvent(new Event('close'));
};
import type { RoutePlanner, RouteSummary } from './route-planner';

function deps(container: HTMLElement) {
  return {
    planner: { } as unknown as RoutePlanner,
    container,
    onPlanStarted: vi.fn(),
    onStatus: vi.fn(),
  };
}

const BASE: RouteSummary = {
  active: true,
  activity: 'walking',
  waypointCount: 2,
  distanceM: 8200,
  pendingLegs: 0,
  hasStraightLegs: false,
  hasFreehandLegs: false,
  hasUnroutedLegs: false,
  snapToPath: true,
  canCloseLoop: true,
  canUndo: true,
  profile: null,
  profileNote: null,
  follow: null,
  following: false,
  currentDistanceM: null,
  sac: null,
  sacNote: null,
  avalanche: null,
  avalancheNote: null,
  name: 'Ben Nevis',
  saved: false,
  unsaved: true,
  startPrompt: null,
};

function render(summary: Partial<RouteSummary>): HTMLElement {
  const container = document.createElement('div');
  renderRoutePanel({ ...BASE, ...summary }, deps(container));
  return container;
}

describe('the planning panel', () => {
  it('leads with one action rather than five identical pills', () => {
    const panel = render({});
    const primary = panel.querySelectorAll('.route-actions button.primary');

    expect(primary).toHaveLength(1);
    expect(primary[0].textContent).toBe('Follow');
  });

  it('has four actions, on one line, with Share above them', () => {
    // There were six — Undo, Save, Share, Follow, Done, Clear — over two lines on a phone.
    const panel = render({});
    const inRow = [...panel.querySelectorAll('.route-actions button')].map((b) => b.textContent);

    expect(inRow).toEqual(['Undo', 'Save', 'Follow', 'Close']);
    expect(panel.querySelector('.route-panel-head .route-share')!.textContent).toBe('Share');
  });

  it('offers Share only for a route there is to send', () => {
    expect(render({ pendingLegs: 1 }).querySelector('.route-share')).toBeNull();
    expect(render({ waypointCount: 1 }).querySelector('.route-share')).toBeNull();
  });

  it('keeps the way out available even on an empty route', () => {
    // While planning, a tap on the map means "waypoint" rather than "open this summit".
    // There must always be a way back.
    const panel = render({ waypointCount: 0, canUndo: false, unsaved: false });
    const close = [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Close');

    expect(close).toBeDefined();
    expect(close!.disabled).toBe(false);
  });

  it('says whether the route is saved', () => {
    const status = (summary: Partial<RouteSummary>) =>
      render(summary).querySelector('.route-status')?.textContent;
    expect(status({ saved: false, unsaved: true })).toBe('Ben NevisNot saved');
    expect(status({ saved: true, unsaved: true })).toBe('Ben NevisUnsaved changes');
    expect(status({ saved: true, unsaved: false })).toBe('Ben NevisSaved');
    expect(status({ waypointCount: 0, unsaved: false })).toBeUndefined();
  });

  describe('closing the route', () => {
    afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

    function renderClosable(summary: Partial<RouteSummary>) {
      const container = document.createElement('div');
      const putBack = vi.fn(() => true);
      const planner = {
        close: vi.fn(() => putBack),
        getName: () => 'Ben Nevis',
      } as unknown as RoutePlanner;
      const onUndoableStatus = vi.fn();
      const onPlanStarted = vi.fn();
      renderRoutePanel(
        { ...BASE, ...summary },
        { planner, container, onPlanStarted, onStatus: vi.fn(), onUndoableStatus },
      );
      const close = [...container.querySelectorAll<HTMLButtonElement>('.route-actions button')].find(
        (b) => b.textContent === 'Close',
      )!;
      return { close, planner, putBack, onUndoableStatus, onPlanStarted };
    }

    const dialogButton = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent === label);

    it('takes a saved, unedited route off the map without asking', () => {
      const { close, planner, onUndoableStatus } = renderClosable({ saved: true, unsaved: false });
      close.click();
      expect(planner.close).toHaveBeenCalled();
      expect(document.querySelector('dialog')).toBeNull();
      expect(onUndoableStatus).not.toHaveBeenCalled();
    });

    it('asks before closing a route that was never saved', () => {
      const { close, planner } = renderClosable({ saved: false, unsaved: true });
      close.click();
      expect(planner.close).not.toHaveBeenCalled();
      expect(document.querySelector('dialog h2')?.textContent).toBe('Save “Ben Nevis”?');
      expect(dialogButton('Save')).toBeDefined();
      expect(dialogButton('Discard')).toBeDefined();
      expect(dialogButton('Keep editing')).toBeDefined();
    });

    it('asks about the changes to a saved route', () => {
      const { close } = renderClosable({ saved: true, unsaved: true });
      close.click();
      expect(document.querySelector('dialog h2')?.textContent).toBe('Save changes to “Ben Nevis”?');
      expect(dialogButton('Discard changes')).toBeDefined();
    });

    it('discards with an Undo that brings the route back', () => {
      const { close, planner, putBack, onUndoableStatus, onPlanStarted } = renderClosable({});
      close.click();
      dialogButton('Discard')!.click();

      expect(planner.close).toHaveBeenCalled();
      expect(onUndoableStatus).toHaveBeenCalledWith('Discarded “Ben Nevis”', expect.objectContaining({ label: 'Undo' }));
      onUndoableStatus.mock.calls[0][1].onSelect();
      expect(putBack).toHaveBeenCalled();
      expect(onPlanStarted).toHaveBeenCalled();
    });

    it('keeps editing when asked to', () => {
      const { close, planner } = renderClosable({});
      close.click();
      dialogButton('Keep editing')!.click();
      expect(planner.close).not.toHaveBeenCalled();
    });

    it('will not save a route with a leg still being worked out', () => {
      const { close } = renderClosable({ pendingLegs: 1 });
      close.click();
      expect(dialogButton('Save')!.disabled).toBe(true);
    });

    it('drops a lone waypoint without a question, but with an Undo', () => {
      const { close, planner, onUndoableStatus } = renderClosable({ waypointCount: 1 });
      close.click();
      expect(document.querySelector('dialog')).toBeNull();
      expect(planner.close).toHaveBeenCalled();
      expect(onUndoableStatus).toHaveBeenCalled();
    });
  });

});

describe('round trip in the panel', () => {
  const roundTrip = (panel: HTMLElement) =>
    [...panel.querySelectorAll<HTMLButtonElement>('.route-tools button')].find(
      (b) => b.textContent === 'Round trip',
    )!;

  it('closes the route back to its start', () => {
    const container = document.createElement('div');
    const planner = { closeLoop: vi.fn() } as unknown as RoutePlanner;
    renderRoutePanel(BASE, { ...deps(container), planner });

    roundTrip(container).click();

    expect(planner.closeLoop).toHaveBeenCalled();
  });

  it('is off when there is nothing to close', () => {
    expect(roundTrip(render({ canCloseLoop: false })).disabled).toBe(true);
  });

  it('stays out of the action row, which only just fits a phone', () => {
    const inRow = [...render({}).querySelectorAll('.route-actions button')].map((b) => b.textContent);
    expect(inRow).not.toContain('Round trip');
  });
});

describe('snap to paths in the panel', () => {
  it('shows the switch as set, and flips the planner when touched', () => {
    const container = document.createElement('div');
    const planner = { setSnapToPath: vi.fn() } as unknown as RoutePlanner;
    renderRoutePanel(BASE, { ...deps(container), planner });

    const toggle = container.querySelector<HTMLInputElement>('.route-snap input[type=checkbox]')!;
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));

    expect(planner.setSnapToPath).toHaveBeenCalledWith(false);
  });

  it('shows the switch off while new legs are drawn straight, with no note under it', () => {
    const panel = render({ snapToPath: false });
    expect(panel.querySelector<HTMLInputElement>('.route-snap input')!.checked).toBe(false);
    expect(panel.querySelector('.route-snap .settings-row-note')).toBeNull();
  });

  const note = (panel: HTMLElement) => panel.querySelector('.route-note.warn')?.textContent ?? '';

  it('does not blame the map for a leg drawn freehand', () => {
    const panel = render({ hasStraightLegs: true, hasFreehandLegs: true });
    expect(note(panel)).toContain('drawn freehand');
    expect(note(panel)).not.toContain('no route was found');
  });

  it('still says when no route was found', () => {
    const panel = render({ hasStraightLegs: true, hasUnroutedLegs: true });
    expect(note(panel)).toContain('no route was found');
    expect(note(panel)).not.toContain('freehand');
  });

  it('names both causes when a route has both', () => {
    const panel = render({ hasStraightLegs: true, hasUnroutedLegs: true, hasFreehandLegs: true });
    expect(note(panel)).toContain('drawn freehand, or no route was found');
  });
});

const store = vi.mocked(await import('./route-store'));

describe('saving', () => {
  function mount(summary: Partial<RouteSummary> = {}) {
    const container = document.createElement('div');
    document.body.append(container);
    const planner = {
      getName: () => 'Ben Nevis',
      getLoadedRouteId: () => null,
      getProfile: () => null,
      getDraft: () => ({
        coordinates: () => [
          [-5.09, 56.81],
          [-5.0, 56.797],
        ],
        totalDistanceM: 8200,
        hasStraightLegs: () => false,
        getWaypoints: () => [],
        getLegs: () => [],
      }),
      load: vi.fn(),
    } as unknown as RoutePlanner;
    const onUndoableStatus = vi.fn();
    const base = deps(container);
    renderRoutePanel({ ...BASE, ...summary }, { ...base, planner, onUndoableStatus });
    return { container, planner, onUndoableStatus, onStatus: base.onStatus };
  }

  afterEach(() => {
    document.body.innerHTML = '';
    store.saveRoute.mockReset();
  });

  it('saves in one tap, under the name the route already has', async () => {
    store.saveRoute.mockImplementation(async (route) => ({ ...route, id: 'r1', createdAt: 1, updatedAt: 1 }) as never);
    const { container, onUndoableStatus } = mount();
    [...container.querySelectorAll<HTMLButtonElement>('.route-actions button')]
      .find((b) => b.textContent === 'Save')!
      .click();

    await vi.waitFor(() => expect(store.saveRoute).toHaveBeenCalled());
    expect(store.saveRoute.mock.calls[0][0]).toMatchObject({ name: 'Ben Nevis' });
    // No name field first.
    expect(container.querySelector('.route-name-input')).toBeNull();
    // Renaming is offered after, not demanded before.
    await vi.waitFor(() => expect(onUndoableStatus).toHaveBeenCalled());
    const [message, action] = onUndoableStatus.mock.calls[0];
    expect(message).toBe('Saved “Ben Nevis”');
    expect(action.label).toBe('Rename');
  });

  it('has nothing to save for a saved route as it was saved', () => {
    const { container } = mount({ saved: true, unsaved: false });
    const save = container.querySelector<HTMLButtonElement>('[data-focus-key="save"]')!;
    expect(save.textContent).toBe('Saved');
    expect(save.disabled).toBe(true);
  });

  it('turns the name itself into the field, with no button of its own', () => {
    const { container } = mount();
    container.querySelector<HTMLButtonElement>('.route-rename')!.click();

    const input = container.querySelector<HTMLInputElement>('.route-status .route-name-input')!;
    expect(input.value).toBe('Ben Nevis');
    expect(document.activeElement).toBe(input);
    expect(container.querySelector('.route-rename')).toBeNull();
    expect(container.querySelector('.route-save-form')).toBeNull();
  });

  const key = (target: HTMLElement, name: string) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  const field = (container: HTMLElement) => container.querySelector<HTMLInputElement>('.route-name-input')!;

  it('saves under the new name on Return, and gives the name back', async () => {
    store.saveRoute.mockImplementation(async (route) => ({ ...route, id: 'r1', createdAt: 1, updatedAt: 1 }) as never);
    const { container, onStatus } = mount();
    container.querySelector<HTMLButtonElement>('.route-rename')!.click();
    field(container).value = '  By the arête ';
    key(field(container), 'Enter');

    expect(container.querySelector('.route-rename')!.textContent).toBe('By the arête');
    expect(document.activeElement).toBe(container.querySelector('.route-rename'));
    await vi.waitFor(() => expect(store.saveRoute).toHaveBeenCalledTimes(1));
    expect(store.saveRoute.mock.calls[0][0]).toMatchObject({ name: 'By the arête' });
    await vi.waitFor(() => expect(onStatus).toHaveBeenCalledWith('Saved “By the arête”', 'ok'));
  });

  it('keeps the change on tapping away', async () => {
    store.saveRoute.mockImplementation(async (route) => ({ ...route, id: 'r1', createdAt: 1, updatedAt: 1 }) as never);
    const { container } = mount();
    container.querySelector<HTMLButtonElement>('.route-rename')!.click();
    field(container).value = 'The long way';
    field(container).blur();

    await vi.waitFor(() => expect(store.saveRoute).toHaveBeenCalledTimes(1));
    expect(store.saveRoute.mock.calls[0][0]).toMatchObject({ name: 'The long way' });
  });

  it('saves nothing on Escape, or for an empty or unchanged name', () => {
    const { container } = mount();
    const rename = () => container.querySelector<HTMLButtonElement>('.route-rename')!.click();

    rename();
    field(container).value = 'Something else';
    key(field(container), 'Escape');
    rename();
    field(container).value = '   ';
    key(field(container), 'Enter');
    rename();
    key(field(container), 'Enter');

    expect(store.saveRoute).not.toHaveBeenCalled();
    expect(container.querySelector('.route-rename')!.textContent).toBe('Ben Nevis');
  });
});

describe('redrawing the panel under someone using it', () => {
  // The panel is redrawn on every GPS fix while a route is open, not only on edits. With
  // the location dot on, the save form — and whatever had been typed into it — was gone
  // within a second, so a route could not be saved at all.
  function mount() {
    const container = document.createElement('div');
    document.body.append(container);
    const panelDeps = {
      ...deps(container),
      planner: { getName: () => '8.20 km route', getLoadedRouteId: () => null } as unknown as RoutePlanner,
    };
    const draw = (summary: Partial<RouteSummary> = {}) =>
      renderRoutePanel({ ...BASE, ...summary }, panelDeps);
    draw();
    return { container, draw };
  }

  const nameInput = (container: HTMLElement) =>
    container.querySelector<HTMLInputElement>('.route-name-input');

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('keeps a half-typed name, where the cursor was, through a redraw', () => {
    const { container, draw } = mount();
    container.querySelector<HTMLButtonElement>('.route-rename')!.click();
    nameInput(container)!.value = 'Ben Nevis by the arête';
    nameInput(container)!.setSelectionRange(4, 4);

    draw({ currentDistanceM: 1200 }); // a GPS fix

    const input = nameInput(container);
    expect(input?.value).toBe('Ben Nevis by the arête');
    expect(document.activeElement).toBe(input);
    expect(input?.selectionStart).toBe(4);
  });

  it('does not take the redraw for tapping away, and save the half-typed name', () => {
    const { container, draw } = mount();
    container.querySelector<HTMLButtonElement>('.route-rename')!.click();
    const before = nameInput(container)!;
    before.value = 'Ben Nev';
    // A browser that reports the blur as the field is taken off the page.
    const blurred = vi.fn();
    before.addEventListener('blur', blurred);
    const originalClear = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!;
    Object.defineProperty(container, 'innerHTML', {
      configurable: true,
      set(value: string) {
        before.dispatchEvent(new FocusEvent('blur'));
        originalClear.set!.call(this, value);
      },
    });

    draw({ currentDistanceM: 1200 });

    expect(blurred).toHaveBeenCalled();
    expect(store.saveRoute).not.toHaveBeenCalled();
    expect(nameInput(container)?.value).toBe('Ben Nev');
  });

  it('ends the renaming once the route no longer stands to be saved', () => {
    // An edit leaves a leg pending; saving then would store a route with a hole in it.
    const { container, draw } = mount();
    container.querySelector<HTMLButtonElement>('.route-rename')!.click();

    draw({ pendingLegs: 1 });

    expect(nameInput(container)).toBeNull();
  });

  it('keeps keyboard focus on the button it was on', () => {
    const { container, draw } = mount();
    [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === 'Undo')!
      .focus();

    draw({ currentDistanceM: 1200 });

    expect((document.activeElement as HTMLElement).textContent).toBe('Undo');
    expect(container.contains(document.activeElement)).toBe(true);
  });
});

describe('the follow screen', () => {
  const following = (offRouteM: number, isOffRoute: boolean) =>
    render({
      following: true,
      follow: { remainingM: 3400, fraction: 0.58, offRouteM, isOffRoute },
    } as Partial<RouteSummary>);

  it('says on or off route in words, not only in colour', () => {
    // Gloves, glare and colour-blindness each defeat colour on its own, and this is the
    // one thing on the screen that changes what you do next.
    expect(following(180, true).querySelector('.follow-state')!.textContent).toMatch(/off route/i);
    expect(following(4, false).querySelector('.follow-state')!.textContent).toMatch(/on route/i);
  });

  it('shows two figures, not a panel full of them', () => {
    const panel = following(4, false);
    expect(panel.querySelectorAll('.follow-figure')).toHaveLength(2);
  });

  it('points back to the route only when there is somewhere to point', () => {
    expect(following(180, true).textContent).toMatch(/dashed red line/i);
    expect(following(4, false).textContent).not.toMatch(/dashed red line/i);
  });

  it('states the background limitation, and that the screen is kept awake', () => {
    // §7 says to state this in the product, not only in the plan.
    const text = following(4, false).textContent ?? '';
    expect(text).toMatch(/background/i);
    expect(text).toMatch(/screen awake/i);
  });

  it('waits visibly rather than showing zeroes before the first fix', () => {
    const panel = render({ following: true, follow: null });
    expect(panel.querySelector('.follow-waiting')).not.toBeNull();
    expect(panel.querySelectorAll('.follow-figure')).toHaveLength(0);
  });

  it('offers one control, and it is the way out', () => {
    const panel = following(4, false);
    const buttons = [...panel.querySelectorAll('.route-actions button')];

    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toBe('Stop following');
  });
});

describe('Naismith time in the panel', () => {
  const profile = {
    points: [],
    ascentM: 1300,
    descentM: 20,
    minEle: 20,
    maxEle: 1345,
    coverage: 1,
  };
  const stats = (panel: HTMLElement) =>
    Object.fromEntries(
      [...panel.querySelectorAll('.route-stat')].map((n) => [
        n.querySelector('dt')!.textContent,
        n.querySelector('dd')!.textContent,
      ]),
    );

  it('estimates from distance and climb', () => {
    // 8.2 km / 5 km/h + 1300 m / 600 m/h = 3.8 hr.
    expect(stats(render({ profile }))['Naismith']).toBe('3 hr 50 min');
  });

  it('gives no time without a climb figure, rather than a flat-ground guess', () => {
    expect(stats(render({ profile: null }))).not.toHaveProperty('Naismith');
  });

  it('times a run at 10 km/h on the flat with the same climb allowance', () => {
    // (8200 m + 1300 m × 8.33) / 10 km/h = 1.9 hr.
    const shown = stats(render({ profile, activity: 'running' }));
    expect(shown['Run time']).toBe('1 hr 55 min');
    expect(shown).not.toHaveProperty('Naismith');
  });

  it('times a ride at 15 km/h on the flat with the same climb allowance', () => {
    // (8200 m + 1300 m × 8.33) / 15 km/h = 1.27 hr.
    expect(stats(render({ profile, activity: 'cycling' }))['Ride time']).toBe('1 hr 15 min');
  });

  it('updates the strip at rest too', () => {
    const strip = document.createElement('div');
    renderRouteStrip({ ...BASE, profile, activity: 'running' }, strip);
    expect(strip.textContent).toContain('1 hr 55 min');
  });
});

describe('the pace field', () => {
  afterEach(() => {
    for (const activity of ['walking', 'running', 'cycling'] as Activity[]) {
      setPaceSetting(activity, DEFAULT_PACE_S_PER_KM[activity]);
    }
  });
  const timeOf = (panel: HTMLElement, label: string) =>
    [...panel.querySelectorAll('.route-stat')]
      .find((n) => n.querySelector('dt')!.textContent === label)!
      .querySelector('dd')!.textContent;

  const profile = { points: [], ascentM: 1300, descentM: 20, minEle: 20, maxEle: 1345, coverage: 1 };
  const runTime = (panel: HTMLElement) =>
    [...panel.querySelectorAll('.route-stat')]
      .find((n) => n.querySelector('dt')!.textContent === 'Run time')!
      .querySelector('dd')!.textContent;

  function plannerFor(summary: Partial<RouteSummary>) {
    const container = document.createElement('div');
    const onStatus = vi.fn();
    const d = {
      ...deps(container),
      onStatus,
      planner: { summary: () => ({ ...BASE, ...summary }) } as unknown as RoutePlanner,
    };
    renderRoutePanel({ ...BASE, ...summary }, d);
    return { container, onStatus };
  }

  it('shows for every activity, as a pace on foot and a speed on a bike', () => {
    const field = (activity: Activity) => {
      const panel = render({ activity });
      return [
        panel.querySelector('.route-pace-label')!.textContent,
        panel.querySelector<HTMLInputElement>('.route-pace input')!.value,
        panel.querySelector('.route-pace-unit')!.textContent,
      ];
    };
    expect(field('walking')).toEqual(['Pace on the flat', '12:00', '/km']);
    expect(field('running')).toEqual(['Pace on the flat', '6:00', '/km']);
    expect(field('cycling')).toEqual(['Speed on the flat', '15', 'km/h']);
  });

  it('works the walking time out again from a pace typed in', () => {
    const { container } = plannerFor({ activity: 'walking', profile });
    expect(timeOf(container, 'Naismith')).toBe('3 hr 50 min');
    const input = container.querySelector<HTMLInputElement>('.route-pace input')!;
    input.value = '15:00';
    input.dispatchEvent(new Event('change'));
    // (8200 m + 1300 m × 8.33) at 15:00 /km = 285 min.
    expect(timeOf(container, 'Naismith')).toBe('4 hr 45 min');
  });

  it('works the ride time out again from a speed typed in', () => {
    const { container } = plannerFor({ activity: 'cycling', profile });
    expect(timeOf(container, 'Ride time')).toBe('1 hr 15 min');
    const input = container.querySelector<HTMLInputElement>('.route-pace input')!;
    input.value = '20';
    input.dispatchEvent(new Event('change'));
    // (8200 m + 1300 m × 8.33) at 20 km/h = 57 min.
    expect(timeOf(container, 'Ride time')).toBe('55 min');
    expect(container.querySelector<HTMLInputElement>('.route-pace input')!.value).toBe('20');
  });

  it('asks for a speed, not a pace, when a ride’s cannot be read', () => {
    const { container, onStatus } = plannerFor({ activity: 'cycling', profile });
    const input = container.querySelector<HTMLInputElement>('.route-pace input')!;
    input.value = '4:00';
    input.dispatchEvent(new Event('change'));
    expect(onStatus).toHaveBeenCalledWith('Enter a speed in km/h, like 15.', 'warn');
    expect(input.value).toBe('15');
  });

  it('shows the pace set, per km', () => {
    const panel = render({ activity: 'running' });
    expect(panel.querySelector<HTMLInputElement>('.route-pace input')!.value).toBe('6:00');
    expect(panel.querySelector('.route-pace-unit')!.textContent).toBe('/km');
  });

  it('works the run time out again from a pace typed in', () => {
    const { container } = plannerFor({ activity: 'running', profile });
    expect(runTime(container)).toBe('1 hr 55 min');

    const input = container.querySelector<HTMLInputElement>('.route-pace input')!;
    input.value = '5:00';
    input.dispatchEvent(new Event('change'));

    // (8200 m + 1300 m × 8.33) at 5:00 /km = 95 min.
    expect(runTime(container)).toBe('1 hr 35 min');
    expect(container.querySelector<HTMLInputElement>('.route-pace input')!.value).toBe('5:00');
  });

  it('puts the pace back and says how to write one when it cannot read it', () => {
    const { container, onStatus } = plannerFor({ activity: 'running', profile });
    const input = container.querySelector<HTMLInputElement>('.route-pace input')!;
    input.value = '5.5';
    input.dispatchEvent(new Event('change'));

    expect(onStatus).toHaveBeenCalledWith(expect.stringMatching(/like 6:00/), 'warn');
    expect(input.value).toBe('6:00');
    expect(runTime(container)).toBe('1 hr 55 min');
  });

  it('writes an entered pace back the way a pace is written', () => {
    const { container } = plannerFor({ activity: 'running', profile });
    document.body.append(container);
    const input = container.querySelector<HTMLInputElement>('.route-pace input')!;
    input.focus();
    input.value = '5.15';
    input.dispatchEvent(new Event('change'));
    expect(container.querySelector<HTMLInputElement>('.route-pace input')!.value).toBe('5:15');
    container.remove();
  });

  it('keeps a pace half typed when a GPS fix redraws the panel', () => {
    const container = document.createElement('div');
    document.body.append(container);
    renderRoutePanel({ ...BASE, activity: 'running' }, deps(container));
    const input = container.querySelector<HTMLInputElement>('.route-pace input')!;
    input.focus();
    input.value = '5:4';

    renderRoutePanel({ ...BASE, activity: 'running' }, deps(container));
    const redrawn = container.querySelector<HTMLInputElement>('.route-pace input')!;
    expect(redrawn.value).toBe('5:4');
    expect(document.activeElement).toBe(redrawn);
    container.remove();
  });
});

describe('the activity picker', () => {
  const picker = (panel: HTMLElement) =>
    [...panel.querySelectorAll<HTMLInputElement>('.route-activity input[type="radio"]')];

  it('offers walk, run and cycle, with the route’s own chosen', () => {
    const panel = render({ activity: 'running' });
    const radios = picker(panel);
    expect(radios.map((r) => r.value)).toEqual(['walking', 'running', 'cycling']);
    expect(radios.filter((r) => r.checked).map((r) => r.value)).toEqual(['running']);
  });

  it('tells the planner when another is picked', () => {
    const container = document.createElement('div');
    const setActivity = vi.fn();
    renderRoutePanel(
      { ...BASE },
      { ...deps(container), planner: { setActivity } as unknown as RoutePlanner },
    );
    const cycle = picker(container).find((r) => r.value === 'cycling')!;
    cycle.checked = true;
    cycle.dispatchEvent(new Event('change'));
    expect(setActivity).toHaveBeenCalledWith('cycling');
  });

  it('says what the map cannot know about cycling, and only for cycling', () => {
    expect(render({ activity: 'cycling' }).querySelector('.route-activity .route-note')?.textContent).toMatch(
      /can’t tell where cycling is allowed/,
    );
    expect(render({ activity: 'walking' }).querySelector('.route-activity .route-note')).toBeNull();
  });
});

describe('SAC grades in the panel', () => {
  const graded = (over: Partial<import('./sac-sampler').SacSummary> = {}) => ({
    hardest: 3,
    metresByGrade: new Map([
      [1, 1400],
      [3, 600],
    ]),
    gradedM: 2000,
    totalM: 8200,
    coverage: 2000 / 8200,
    ...over,
  });

  it('shows the hardest graded section, labelled as graded', () => {
    const panel = render({ sac: graded() });

    const labels = [...panel.querySelectorAll('.route-stat dt')].map((n) => n.textContent);
    expect(labels).toContain('Hardest graded');
    expect(panel.textContent).toContain('T3');
  });

  it('breaks the distance down by grade', () => {
    const panel = render({ sac: graded() });

    const chips = [...panel.querySelectorAll('.sac-chip')].map((n) => n.textContent);
    expect(chips).toHaveLength(2);
    expect(chips[0]).toContain('T1');
    expect(chips[1]).toContain('T3');
  });

  it('says how much of the route is graded at all', () => {
    const panel = render({ sac: graded() });

    // The whole point: "T3" on a route where three quarters of the ground carries no
    // grade must not read as "this route is T3".
    expect(panel.textContent).toContain('24%');
  });

  it('does not claim partial coverage when the whole route is graded', () => {
    const panel = render({
      sac: graded({ gradedM: 8200, coverage: 1, metresByGrade: new Map([[2, 8200]]), hardest: 2 }),
    });

    expect(panel.textContent).toContain('Graded along the whole route');
    expect(panel.textContent).not.toContain('%');
  });

  it('distinguishes an ungraded route from an easy one', () => {
    const panel = render({
      sac: graded({ hardest: null, metresByGrade: new Map(), gradedM: 0, coverage: 0 }),
    });

    expect(panel.querySelectorAll('.sac-chip')).toHaveLength(0);
    expect(panel.textContent).toContain('No SAC grades');
    // Never a grade for a route we know nothing about.
    expect(panel.textContent).not.toContain('T1');
  });

  it('says nothing at all when no grade archive covers the route', () => {
    const panel = render({ sac: null });

    expect(panel.querySelector('.route-sac')).toBeNull();
    expect([...panel.querySelectorAll('.route-stat dt')].map((n) => n.textContent)).not.toContain(
      'Hardest graded',
    );
  });
});

describe('avalanche terrain in the panel', () => {
  const along = (n: number): LngLat[] =>
    Array.from({ length: n }, (_, i) => [-5.0, 56.8 + i * 0.001] as LngLat);
  const steep = summariseAvalancheTerrain(along(4), [
    { slope: 0, aspect: null },
    { slope: 33, aspect: 1 },
    { slope: 41, aspect: 1 },
    { slope: 0, aspect: null },
  ]);
  const gentle = summariseAvalancheTerrain(along(3), [
    { slope: 0, aspect: null },
    { slope: 0, aspect: null },
    { slope: 0, aspect: null },
  ]);

  afterEach(() => {
    avalancheLayerOn.value = false;
  });

  it('stays out of the panel while the layer is off', () => {
    const panel = render({ avalanche: steep });
    expect(panel.querySelector('.route-avalanche')).toBeNull();
  });

  it('breaks the route down by slope class, with the steepest slope and the caveat', () => {
    avalancheLayerOn.value = true;
    const block = render({ avalanche: steep }).querySelector('.route-avalanche')!;

    const grades = [...block.querySelectorAll('.sac-chip-grade')].map((chip) => chip.textContent);
    expect(grades).toEqual(['30–34°', '40–44°']);
    expect(block.textContent).toMatch(/Steepest slope crossed: 41°\./);
    expect(block.textContent).toMatch(/never seen the snow/);
  });

  it('says nothing reaches 25° — not that the route is safe — on gentle ground', () => {
    avalancheLayerOn.value = true;
    const block = render({ avalanche: gentle }).querySelector('.route-avalanche')!;
    expect(block.textContent).toMatch(/Nowhere on this route reaches 25°\./);
    expect(block.textContent).not.toMatch(/safe/i);
    expect(block.textContent).toMatch(/slide onto you from above/);
  });

  it('reports a read failure instead of an empty breakdown', () => {
    avalancheLayerOn.value = true;
    const panel = render({ avalancheNote: 'Could not read avalanche terrain: boom' });
    expect(panel.textContent).toMatch(/Could not read avalanche terrain: boom/);
  });
});

describe('sharing from the panel', () => {
  const line: LngLat[] = [
    [-5.09, 56.81],
    [-5.0, 56.797],
  ];
  const planner = {
    getDraft: () => ({
      coordinates: () => line,
      getWaypoints: () => [
        { id: 'a', lng: line[0][0], lat: line[0][1] },
        { id: 'b', lng: line[1][0], lat: line[1][1] },
      ],
      getLegs: () => [{ coords: line, distanceM: pathLengthMetres(line), kind: 'snapped', wayNames: [] }],
    }),
    getProfile: () => null,
    getName: () => 'Ben Nevis',
  } as unknown as RoutePlanner;

  function shareButton(summary: Partial<RouteSummary> = {}) {
    const container = document.createElement('div');
    renderRoutePanel({ ...BASE, ...summary }, { ...deps(container), planner });
    return [...container.querySelectorAll('button')].find((b) => b.textContent === 'Share')!;
  }

  afterEach(() => {
    document.querySelectorAll('dialog').forEach((dialog) => dialog.remove());
  });

  it('waits until the route is complete', () => {
    expect(shareButton({ pendingLegs: 1 })).toBeUndefined();
    expect(shareButton()).toBeDefined();
  });

  it('offers the two file formats, and no link', () => {
    shareButton().click();
    const labels = [...document.querySelectorAll('dialog button')].map((b) => b.textContent);
    expect(labels).toEqual(['GPX', 'GeoJSON', 'Cancel']);
    expect(document.querySelector('dialog')!.textContent).not.toMatch(/link/i);
  });
});

describe('pasting a route', () => {
  async function sheet() {
    const container = document.createElement('div');
    const planner = { load: vi.fn(() => null), activate: vi.fn(), clear: vi.fn() };
    const opened = { ...deps(container), planner: planner as unknown as RoutePlanner };
    await renderRoutesSheet(opened);
    const paste = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Paste a route')!;
    paste.click();
    return { container, planner, opened };
  }

  function submit(container: HTMLElement, text: string) {
    container.querySelector('textarea')!.value = text;
    container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  }

  it('opens pasted GPX text', async () => {
    const { container, planner } = await sheet();
    submit(
      container,
      `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Filed</name><trkseg>
        <trkpt lat="56.81" lon="-5.09"></trkpt><trkpt lat="56.797" lon="-5.0"></trkpt>
      </trkseg></trk></gpx>`,
    );
    expect(planner.load).toHaveBeenCalledWith(expect.objectContaining({ name: 'Filed' }));
  });

  it('takes a ratmap link for nothing it can read, and opens nothing', async () => {
    const { container, planner, opened } = await sheet();
    submit(container, 'https://example.org/ratmap/#r=AAAA');
    expect(planner.load).not.toHaveBeenCalled();
    expect(opened.onStatus).toHaveBeenCalledWith(expect.any(String), 'error');
  });

  it('ignores an empty field', async () => {
    const { container, planner, opened } = await sheet();
    submit(container, '   ');
    expect(planner.load).not.toHaveBeenCalled();
    expect(opened.onStatus).not.toHaveBeenCalled();
  });
});

describe('before a route is drawn', () => {
  function renderWith(summary: Partial<RouteSummary>, extra: Record<string, unknown> = {}) {
    const container = document.createElement('div');
    const planner = {
      getDraft: () => ({ getWaypoints: () => extra.waypoints ?? [] }),
      dismissStartPrompt: vi.fn(),
      startFromMyLocation: vi.fn(),
    } as unknown as RoutePlanner;
    const onGetRegion = vi.fn();
    renderRoutePanel(
      { ...BASE, ...summary },
      {
        planner,
        container,
        onPlanStarted: vi.fn(),
        onStatus: vi.fn(),
        onGetRegion,
        viewCentre: () => [-5, 56.8],
        ...(extra.regionOffer ? { regionOffer: extra.regionOffer as never } : {}),
      },
    );
    return { container, planner, onGetRegion };
  }

  it('says there is no map here before any point is placed, and offers the region', () => {
    const regionOffer = vi.fn(() => ({
      kind: 'region',
      region: { name: 'Scotland', totalBytes: 1_400_000_000 },
    }));
    const { container, onGetRegion } = renderWith(
      { waypointCount: 0, profileNote: 'Elevation profile needs a downloaded region.' },
      { regionOffer },
    );

    // Asked about where the map is looking: there is no route yet.
    expect(regionOffer).toHaveBeenCalledWith([[-5, 56.8]]);
    expect(container.querySelector('.route-missing-map')!.textContent).toMatch(/straight lines/);
    const get = container.querySelector<HTMLButtonElement>('.route-get-region')!;
    expect(get.textContent).toMatch(/^Get Scotland \(/);
    get.click();
    expect(onGetRegion).toHaveBeenCalledWith('Scotland');
    // Said once, not twice.
    expect(container.textContent).not.toContain('Elevation profile needs a downloaded region.');
  });

  it('says nothing about maps where one is downloaded', () => {
    const { container } = renderWith({ waypointCount: 0 }, { regionOffer: () => null });
    expect(container.querySelector('.route-missing-map')).toBeNull();
  });

  it('asks where the route starts, while it is still to come', () => {
    const { container, planner } = renderWith({
      waypointCount: 1,
      startPrompt: { kind: 'tap', awayM: 120_000 },
    });
    expect(container.querySelector('.route-start-prompt')!.textContent).toMatch(
      /You’re 120 km away\. Tap the map where you’ll start\./,
    );
    [...container.querySelectorAll<HTMLButtonElement>('.route-start-prompt button')][0].click();
    expect(planner.dismissStartPrompt).toHaveBeenCalled();
  });

  it('offers to start from where you are, unless it is already asking', () => {
    const button = (container: HTMLElement) =>
      [...container.querySelectorAll<HTMLButtonElement>('.route-tools button')].find(
        (b) => b.textContent === 'From my location',
      )!;
    const idle = renderWith({ waypointCount: 0 });
    expect(button(idle.container).hidden).toBe(false);
    button(idle.container).click();
    expect(idle.planner.startFromMyLocation).toHaveBeenCalled();

    const asking = renderWith({ waypointCount: 1, startPrompt: { kind: 'locating' } });
    expect(button(asking.container).hidden).toBe(true);
  });
});

describe('the route strip', () => {
  const PROFILE = {
    points: [
      { distanceM: 0, ele: 100, lngLat: [0, 0] },
      { distanceM: 4100, ele: 900, lngLat: [0, 0] },
      { distanceM: 8200, ele: 120, lngLat: [0, 0] },
    ],
    ascentM: 812,
    descentM: 780,
    minEle: 100,
    maxEle: 900,
    coverage: 1,
  } as unknown as RouteSummary['profile'];
  const strip = (summary: Partial<RouteSummary>) => {
    const element = document.createElement('div');
    renderRouteStrip({ ...BASE, ...summary }, element);
    return element;
  };
  const open = (summary: Partial<RouteSummary>) => strip(summary).querySelector('.route-strip-open')!;
  const undo = (summary: Partial<RouteSummary>) =>
    strip(summary).querySelector<HTMLButtonElement>('.route-strip-undo');

  it('sums the route up in a line: distance, climb, time, and the shape of the climb', () => {
    const element = strip({ profile: PROFILE });
    expect(element.hidden).toBe(false);
    const figures = element.querySelector('.route-strip-figures')!.textContent!;
    expect(figures).toContain('8.20 km');
    expect(figures).toContain('↑ 812 m');
    expect(figures.split(' · ')).toHaveLength(3);
    expect(element.querySelector('svg.route-strip-chart')).not.toBeNull();
    expect(open({ profile: PROFILE }).getAttribute('aria-label')).toMatch(/^Planned route: 8\.20 km/);
  });

  it('gives the distance alone until there is a profile, and says when legs are still coming', () => {
    expect(strip({}).querySelector('.route-strip-figures')!.textContent).toBe('8.20 km');
    expect(strip({}).querySelector('svg')).toBeNull();
    expect(strip({ pendingLegs: 1 }).textContent).toMatch(/working out the route/);
  });

  it('stays hidden until there is a route, or while planning a first point', () => {
    expect(strip({ waypointCount: 0 }).hidden).toBe(true);
    expect(strip({ active: false }).hidden).toBe(true);
    expect(strip({ active: false, following: true }).hidden).toBe(false);
    // One point down: nothing to sum yet, but it can be taken back from here.
    expect(strip({ waypointCount: 1 }).hidden).toBe(false);
    expect(strip({ waypointCount: 1 }).textContent).toMatch(/tap the next point/);
    expect(strip({ active: false, following: true, waypointCount: 1 }).hidden).toBe(true);
  });

  it('offers Undo while planning, beside the summary rather than inside it', () => {
    const button = undo({})!;
    expect(button.textContent).toBe('Undo');
    expect(button.disabled).toBe(false);
    expect(button.closest('.route-strip-open')).toBeNull();
    expect(undo({ canUndo: false })!.disabled).toBe(true);
  });

  it('offers no Undo while following, when the route is not edited', () => {
    expect(undo({ following: true })).toBeNull();
  });
});


describe('duplicating a saved route', () => {
  const saved = {
    id: 'route-1',
    name: 'Ben Nevis',
    coords: [
      [-5.09, 56.81],
      [-5.0, 56.797],
    ] as LngLat[],
    distanceM: 8200,
    ascentM: 1300,
    descentM: 20,
    hasStraightLegs: false,
    createdAt: 1,
    updatedAt: 1,
  };

  it('saves a copy under a new name and offers to take it back', async () => {
    const store = await import('./route-store');
    vi.mocked(store.listRoutes).mockResolvedValue([saved]);
    vi.mocked(store.saveRoute).mockImplementation(async (route) => ({ ...saved, ...route, id: 'route-2' }));
    const container = document.createElement('div');
    const onUndoableStatus = vi.fn();
    await renderRoutesSheet({ ...deps(container), onUndoableStatus });

    container.querySelector<HTMLButtonElement>('[aria-label="Duplicate Ben Nevis"]')!.click();

    await vi.waitFor(() => expect(onUndoableStatus).toHaveBeenCalled());
    expect(store.saveRoute).toHaveBeenCalledWith(expect.objectContaining({ name: 'Ben Nevis (copy)', coords: saved.coords }));
    expect(vi.mocked(store.saveRoute).mock.calls[0][0]).not.toHaveProperty('id');
    expect(onUndoableStatus.mock.calls[0][0]).toBe('Duplicated as “Ben Nevis (copy)”');

    onUndoableStatus.mock.calls[0][1].onSelect();
    expect(store.deleteRoute).toHaveBeenCalledWith('route-2');
    vi.mocked(store.listRoutes).mockResolvedValue([]);
  });
});
