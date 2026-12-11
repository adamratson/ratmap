import { describe, expect, it, vi } from 'vitest';
import type { Map as MLMap } from 'maplibre-gl';
import { SAC_GRADES, addSacLayers, sacGradeInfo, sacPathAt } from './sac';
import { blend, contrast, paintValue, styleColor } from '../test-support/paint-value';

function fakeMap(layerIds: string[], features: Array<Record<string, unknown>> = []) {
  return {
    getStyle: () => ({ layers: layerIds.map((id) => ({ id })) }),
    getLayer: (id: string) => (layerIds.includes(id) ? { id } : undefined),
    queryRenderedFeatures: vi.fn(() => features.map((properties) => ({ properties }))),
    addLayer: vi.fn(),
  } as unknown as MLMap & { queryRenderedFeatures: ReturnType<typeof vi.fn> };
}

describe('the scale', () => {
  it('covers T1 to T6, each with its own colour', () => {
    expect(SAC_GRADES.map((entry) => entry.grade)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(SAC_GRADES.map((entry) => entry.color)).size).toBe(6);
    expect(SAC_GRADES.map((entry) => entry.short)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
  });

  it('has no grade for a value outside the scale', () => {
    // The tiles cannot carry these — build-sac.sh drops them — and if that ever changes,
    // no grade is the right answer rather than the nearest one.
    for (const value of [0, 7, 2.5, '3', null, undefined]) {
      expect(sacGradeInfo(value)).toBeNull();
    }
    expect(sacGradeInfo(3)?.short).toBe('T3');
  });
});

describe('sacPathAt', () => {
  it('returns nothing before any region has added its layers', () => {
    // queryRenderedFeatures throws on an unknown layer id, and these layers come and go
    // with region downloads — so the tap handler must never name one blindly.
    const map = fakeMap([]);

    expect(sacPathAt(map, [10, 10])).toBeNull();
    expect(map.queryRenderedFeatures).not.toHaveBeenCalled();
  });

  it('reads the grade of the path under the tap', () => {
    const map = fakeMap(['region-lochaber-sac-band'], [{ t: 4, name: 'Ledge Route' }]);

    const hit = sacPathAt(map, [10, 10], 0);

    expect(hit?.grade?.short).toBe('T4');
    expect(hit?.properties.name).toBe('Ledge Route');
  });

  it('reports the harder of two graded paths inside one tap box', () => {
    const map = fakeMap(['region-lochaber-sac-band'], [{ t: 2 }, { t: 5 }, { t: 3 }]);

    // Rounding down here would tell someone a T5 scramble is a T2 walk.
    expect(sacPathAt(map, [10, 10], 12)?.grade?.short).toBe('T5');
  });

  it('finds a narrow band under a mouse on the path’s edge, not only dead on it', () => {
    const map = fakeMap(['region-lochaber-sac-band'], [{ t: 2 }]);

    sacPathAt(map, [10, 10]);

    expect(map.queryRenderedFeatures).toHaveBeenCalledWith(
      [
        [8, 8],
        [12, 12],
      ],
      { layers: ['region-lochaber-sac-band'] },
    );
  });

  it('queries every downloaded region rather than one', () => {
    const map = fakeMap(
      ['region-lochaber-sac-band', 'region-cairngorms-sac-band', 'region-lochaber-sac-labels'],
      [{ t: 1 }],
    );

    sacPathAt(map, [10, 10], 0);

    expect(map.queryRenderedFeatures).toHaveBeenCalledWith(
      [10, 10],
      // The label layer is not a tap target: it is text, and the band is the wide one.
      { layers: ['region-lochaber-sac-band', 'region-cairngorms-sac-band'] },
    );
  });
});

describe('addSacLayers', () => {
  it('colours the band by grade, from the tiles own property', () => {
    const map = fakeMap([]);

    addSacLayers(map, 'region-lochaber-sac', { minzoom: 12, theme: 'light' });

    const band = vi.mocked(map.addLayer).mock.calls[0][0] as unknown as Record<string, unknown>;
    const color = JSON.stringify((band.paint as Record<string, unknown>)['line-color']);
    for (const entry of SAC_GRADES) expect(color).toContain(entry.color);
    // A grade the ramp does not know must not borrow another grade's colour.
    expect(color).toContain('#8b8b8b');
  });

  it('draws the night bands in a lighter ramp, every grade readable on graphite', () => {
    const map = fakeMap([]);
    addSacLayers(map, 'region-lochaber-sac', { minzoom: 12, theme: 'dark' });
    const band = vi.mocked(map.addLayer).mock.calls[0][0] as unknown as Record<string, unknown>;
    const color = JSON.stringify((band.paint as Record<string, unknown>)['line-color']);
    for (const entry of SAC_GRADES) expect(color).toContain(entry.nightColor);

    // At the band's full strength (0.6) over night earth: the day ramp gave T5 1.8:1 and
    // T6 1.5, the hardest grades the faintest.
    for (const entry of SAC_GRADES) {
      expect([entry.short, contrast(blend(entry.nightColor, '#161a1f', 0.6), '#161a1f') >= 3]).toEqual([
        entry.short,
        true,
      ]);
    }
  });

  it('keeps the bands quiet at the zooms where every graded path is in view', () => {
    const map = fakeMap([]);

    addSacLayers(map, 'region-lochaber-sac', { minzoom: 12, theme: 'light' });

    const band = vi.mocked(map.addLayer).mock.calls[0][0] as unknown as Record<string, unknown>;
    const opacity = (band.paint as Record<string, unknown>)['line-opacity'];
    const at = (zoom: number) => paintValue('line', 'line-opacity', opacity, zoom) as number;
    expect(at(12)).toBeLessThan(at(14.5) / 2);
    expect(at(13)).toBeLessThan(at(14.5));
    expect(at(16)).toBe(at(14.5));
  });

  it('draws the grade as a narrow band round the path, not a ribbon', () => {
    // At 4-12 px it was the widest thing on a graded path from z14 (Andorra, 2026-11-27).
    const map = fakeMap([]);
    addSacLayers(map, 'region-lochaber-sac', { minzoom: 12, theme: 'light' });
    const band = vi.mocked(map.addLayer).mock.calls[0][0] as unknown as Record<string, unknown>;
    const width = (zoom: number) =>
      paintValue('line', 'line-width', (band.paint as Record<string, unknown>)['line-width'], zoom) as number;
    expect(width(12)).toBe(2.5);
    expect(width(14)).toBeLessThan(4);
    expect(width(16)).toBe(7);
  });
});

describe('grade labels', () => {
  it('reads every grade against the white badge it is drawn on', () => {
    // The band colours are tuned to read as lines on the ground; as text on white, T3's
    // ochre was 2.3:1. Each grade has a darker label ink of its own hue.
    for (const grade of SAC_GRADES) {
      expect([grade.grade, contrast(grade.labelColor, '#ffffff') >= 4.5]).toEqual([grade.grade, true]);
    }
  });

  it('draws the label layer in the label ink, not the band colour', () => {
    const map = fakeMap([]);

    addSacLayers(map, 'region-lochaber-sac', { minzoom: 12, theme: 'light' });

    const labels = vi
      .mocked(map.addLayer)
      .mock.calls.map(([layer]) => layer as unknown as { type: string; paint: Record<string, unknown> })
      .find((layer) => layer.type === 'symbol')!;
    for (const grade of SAC_GRADES) {
      expect(paintValue('symbol', 'text-color', labels.paint['text-color'], 15, { t: grade.grade })).toEqual(
        styleColor(grade.labelColor),
      );
    }
  });
});
