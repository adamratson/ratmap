import { describe, expect, it } from 'vitest';
import { RouteDraft } from './route-model';
import type { ComputedLeg } from './router';
import type { LngLat } from './geo';

const A: LngLat = [-5.08, 56.81];
const B: LngLat = [-5.04, 56.8];
const C: LngLat = [-5.0, 56.797];

function leg(coords: LngLat[], kind: ComputedLeg['kind'] = 'snapped'): ComputedLeg {
  return { coords, distanceM: 1000, kind, wayNames: [] };
}

/** Fill every pending leg with a straight two-point stand-in for the router's answer. */
function computeAll(
  draft: RouteDraft,
  kind: ComputedLeg['kind'] = 'snapped',
  costing: ComputedLeg['costing'] = undefined,
): void {
  for (const index of draft.pendingLegs()) {
    const ends = draft.legEnds(index)!;
    draft.setLeg(index, { ...leg([ends[0], ends[1]], kind), ...(costing ? { costing } : {}) });
  }
}

describe('RouteDraft.add', () => {
  it('starts no leg for the first waypoint', () => {
    const draft = new RouteDraft();
    draft.add(A);
    expect(draft.waypointCount).toBe(1);
    expect(draft.pendingLegs()).toEqual([]);
  });

  it('adds a pending leg for each waypoint after the first', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    expect(draft.pendingLegs()).toEqual([0, 1]);
  });

  it('commits the waypoint before any leg is computed (C11)', () => {
    // The constraint in full: placement must not wait on a successful snap, or editing
    // with no usable network becomes impossible.
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    expect(draft.getWaypoints()).toHaveLength(2);
    expect(draft.isComplete()).toBe(false);
  });
});

describe('RouteDraft.move', () => {
  it('invalidates only the legs touching the moved waypoint', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    draft.add([-4.96, 56.79]);
    computeAll(draft);

    const middle = draft.getWaypoints()[1];
    draft.move(middle.id, [-5.05, 56.805]);

    expect(draft.pendingLegs()).toEqual([0, 1]);
  });

  it('drops a name that belonged to the old position', () => {
    const draft = new RouteDraft();
    const waypoint = draft.add(A, { name: 'Ben Nevis', ele: 1345 });
    draft.add(B);
    draft.move(waypoint.id, B);
    expect(draft.getWaypoints()[0].name).toBeUndefined();
    expect(draft.getWaypoints()[0].ele).toBeUndefined();
  });

  it('reports an unknown id rather than moving something else', () => {
    const draft = new RouteDraft();
    draft.add(A);
    expect(draft.move('nope', B)).toBe(false);
  });
});

describe('RouteDraft.remove', () => {
  it('fuses the two legs either side of an interior waypoint', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    computeAll(draft);

    draft.remove(draft.getWaypoints()[1].id);

    expect(draft.waypointCount).toBe(2);
    expect(draft.getLegs()).toHaveLength(1);
    expect(draft.pendingLegs()).toEqual([0]);
  });

  it('drops the trailing leg when the last waypoint goes', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    computeAll(draft);

    draft.remove(draft.getWaypoints()[2].id);

    expect(draft.getLegs()).toHaveLength(1);
    expect(draft.isComplete()).toBe(true);
  });

  it('drops the leading leg when the first waypoint goes', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    computeAll(draft);

    draft.remove(draft.getWaypoints()[0].id);

    expect(draft.getLegs()).toHaveLength(1);
    expect(draft.isComplete()).toBe(true);
  });

  it('leaves no legs behind when the last waypoint is removed', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.remove(draft.getWaypoints()[0].id);
    expect(draft.getLegs()).toEqual([]);
  });
});

describe('RouteDraft.insertOnLine', () => {
  it('splits the leg the point is nearest to', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    computeAll(draft);

    // Just off the second leg.
    draft.insertOnLine([-5.02, 56.7985]);

    expect(draft.waypointCount).toBe(4);
    expect(draft.getWaypoints()[2].lng).toBeCloseTo(-5.02, 6);
    expect(draft.pendingLegs()).toEqual([1, 2]);
  });

  it('picks the leg by its real geometry, not by its endpoints', () => {
    // An out-and-back: both legs share endpoints, but only the first one goes north.
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(C);
    draft.add(A);
    const north: LngLat = [-5.04, 56.83];
    const south: LngLat = [-5.04, 56.77];
    draft.setLeg(0, leg([A, north, C]));
    draft.setLeg(1, leg([C, south, A]));

    draft.insertOnLine([-5.04, 56.769]);

    // Nearest to the southern return leg, so it must land *after* the turn-around point
    // at C — position 2 — not between A and C where the endpoints alone would put it.
    expect(draft.waypointCount).toBe(4);
    expect(draft.getWaypoints()[2].lng).toBeCloseTo(-5.04, 6);
    expect(draft.getWaypoints()[2].lat).toBeCloseTo(56.769, 6);
  });

  it('does nothing with fewer than two waypoints', () => {
    const draft = new RouteDraft();
    draft.add(A);
    expect(draft.insertOnLine(B)).toBeNull();
  });
});

describe('RouteDraft.undo', () => {
  it('restores the previous waypoint set', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    expect(draft.undo()).toBe(true);
    expect(draft.waypointCount).toBe(2);
  });

  it('restores computed geometry, not just waypoints', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    computeAll(draft);
    expect(draft.isComplete()).toBe(true);

    draft.add(C);
    draft.undo();

    // The leg that was already computed must come back computed — otherwise every undo
    // triggers a pointless reroute of geometry that was never invalidated.
    expect(draft.isComplete()).toBe(true);
  });

  it('reports nothing to undo on a fresh draft', () => {
    const draft = new RouteDraft();
    expect(draft.canUndo).toBe(false);
    expect(draft.undo()).toBe(false);
  });

  it('undoes a delete', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.remove(draft.getWaypoints()[0].id);
    draft.undo();
    expect(draft.waypointCount).toBe(2);
  });
});

describe('RouteDraft.coordinates', () => {
  it('joins legs without repeating the shared waypoint', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    draft.setLeg(0, leg([A, B]));
    draft.setLeg(1, leg([B, C]));
    expect(draft.coordinates()).toEqual([A, B, C]);
  });

  it('renders a lone waypoint as a single position', () => {
    const draft = new RouteDraft();
    draft.add(A);
    expect(draft.coordinates()).toEqual([A]);
  });

  it('sums leg distances', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    computeAll(draft);
    expect(draft.totalDistanceM).toBe(2000);
  });

  it('flags a route that fell back to straight legs', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    computeAll(draft, 'straight');
    expect(draft.hasStraightLegs()).toBe(true);
  });
});

describe('RouteDraft freehand legs', () => {
  it('routes a leg unless the waypoint it arrives at was placed freehand', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B, { freehand: true });
    draft.add(C);
    expect([draft.legSnaps(0), draft.legSnaps(1)]).toEqual([false, true]);
  });

  it('keeps a leg freehand when its waypoint is dragged', () => {
    const draft = new RouteDraft();
    draft.add(A);
    const b = draft.add(B, { freehand: true });
    computeAll(draft);

    draft.move(b.id, C);

    expect(draft.pendingLegs()).toEqual([0]);
    expect(draft.legSnaps(0)).toBe(false);
  });

  it('draws both halves of a split leg the way the inserted waypoint asks', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(C);
    draft.insertAt(1, B, { freehand: true });
    expect([draft.legSnaps(0), draft.legSnaps(1)]).toEqual([false, false]);

    draft.insertAt(1, [-5.06, 56.805]);
    expect([draft.legSnaps(0), draft.legSnaps(1), draft.legSnaps(2)]).toEqual([true, true, false]);
  });

  it('draws a leg added before the start the way the new waypoint asks', () => {
    const draft = new RouteDraft();
    draft.add(B);
    draft.insertAt(0, A, { freehand: true });
    expect(draft.legSnaps(0)).toBe(false);
  });

  it('tells a freehand leg apart from one that failed to route', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.setLeg(0, { ...leg([A, B], 'straight'), freehand: true });
    expect([draft.hasStraightLegs(), draft.hasFreehandLegs(), draft.hasUnroutedLegs()]).toEqual([
      true,
      true,
      false,
    ]);

    draft.add(C);
    draft.setLeg(1, leg([B, C], 'straight'));
    expect(draft.hasUnroutedLegs()).toBe(true);
  });

  it('undoes back to the mode a leg had', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(C, { freehand: true });
    draft.insertAt(1, B);
    draft.undo();
    expect(draft.legSnaps(0)).toBe(false);
  });
});

describe('RouteDraft.closeLoop', () => {
  it('finishes on a copy of the start, with a leg to compute', () => {
    const draft = new RouteDraft();
    const start = draft.add(A, { name: 'Achintee', ele: 30 });
    draft.add(B);
    computeAll(draft);

    const finish = draft.closeLoop()!;

    expect(finish).toMatchObject({ lng: A[0], lat: A[1], name: 'Achintee', ele: 30 });
    expect(finish.id).not.toBe(start.id);
    expect(draft.pendingLegs()).toEqual([1]);
    expect(draft.legEnds(1)).toEqual([B, A]);
    expect(draft.isLoop()).toBe(true);
  });

  it('does nothing without a route, or on one already closed', () => {
    const draft = new RouteDraft();
    draft.add(A);
    expect(draft.closeLoop()).toBeNull();

    draft.add(B);
    draft.closeLoop();
    expect(draft.canCloseLoop()).toBe(false);
    expect(draft.closeLoop()).toBeNull();
    expect(draft.waypointCount).toBe(3);
  });

  it('draws the way home freehand when asked', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.closeLoop({ freehand: true });
    expect(draft.legSnaps(1)).toBe(false);
  });

  it('is undone in one step', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.closeLoop();
    draft.undo();
    expect(draft.waypointCount).toBe(2);
    expect(draft.canCloseLoop()).toBe(true);
  });

  it('opens again once the finish is moved off the start', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    const finish = draft.closeLoop()!;
    draft.move(finish.id, C);
    expect(draft.isLoop()).toBe(false);
  });
});

describe('RouteDraft.setActivity', () => {
  function routed(costing: 'foot' | 'bicycle' = 'foot'): RouteDraft {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C);
    computeAll(draft, 'snapped', costing);
    return draft;
  }

  it('walks unless told otherwise', () => {
    expect(new RouteDraft().activity).toBe('walking');
  });

  it('routes every routed leg again when the change is to or from cycling', () => {
    const draft = routed();
    draft.setActivity('cycling');
    expect(draft.activity).toBe('cycling');
    expect(draft.pendingLegs()).toEqual([0, 1]);
  });

  it('keeps the line between walking and running, which share the paths', () => {
    const draft = routed();
    draft.setActivity('running');
    expect(draft.activity).toBe('running');
    expect(draft.pendingLegs()).toEqual([]);
  });

  it('leaves geometry from a file and freehand legs as they are', () => {
    // No costing: not the router's line, so not the router's to change.
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.add(C, { freehand: true });
    draft.setLeg(0, leg([A, B]));
    draft.setLeg(1, { ...leg([B, C], 'straight'), freehand: true });
    draft.setActivity('cycling');
    expect(draft.pendingLegs()).toEqual([]);
  });

  it('is an edit, undone with the legs it threw away', () => {
    const draft = routed();
    const before = draft.getLegs();
    draft.setActivity('cycling');
    expect(draft.undo()).toBe(true);
    expect(draft.activity).toBe('walking');
    expect(draft.getLegs()).toEqual(before);
  });

  it('does nothing when set to the activity already in use', () => {
    const draft = routed();
    const before = draft.getLegs();
    draft.setActivity('walking');
    expect(draft.getLegs()).toEqual(before);
    draft.undo();
    // The undo took back the last leg's routing, not a non-change of activity.
    expect(draft.waypointCount).toBe(2);
  });

  it('survives a round trip through its state', () => {
    const draft = routed('bicycle');
    draft.setActivity('cycling');
    expect(new RouteDraft(draft.toState()).activity).toBe('cycling');
  });
});

describe('RouteDraft state round-trip', () => {
  it('restores to an independent copy', () => {
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    computeAll(draft);

    const state = draft.toState();
    const restored = new RouteDraft(state);
    // Mutating the source must not reach through into the copy — saved routes are
    // irreplaceable user data and aliasing them is how they get corrupted.
    draft.add(C);

    expect(restored.waypointCount).toBe(2);
    expect(restored.isComplete()).toBe(true);
  });
});

describe('RouteDraft.setLeg', () => {
  it('discards a result whose leg no longer exists', () => {
    // Legs are computed asynchronously; a result can land after its waypoint was deleted.
    const draft = new RouteDraft();
    draft.add(A);
    draft.add(B);
    draft.remove(draft.getWaypoints()[1].id);
    draft.setLeg(0, leg([A, B]));
    expect(draft.getLegs()).toEqual([]);
  });
});
