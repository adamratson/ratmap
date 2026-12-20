import { expect, test, type Page } from '@playwright/test';
import type { Map as MLMap } from 'maplibre-gl';
import { gotoApp } from './helpers';

// Which side of a cliff its teeth hang on. OSM draws a cliff with the drop on the right of
// the way, and src/map/cliffs.ts's DROP_SIDE says which half of its line pattern MapLibre
// lays there — which depends on how the line bucket orients each line's normal, so it is
// checked here, on the real renderer, not reasoned out from the shader.
//
// A line of the cliff layer's own style is drawn across an empty stretch of sea, once
// running east and once running west; the teeth must hang south of the eastbound line and
// north of the westbound one.

const LINE_LAT = 50;
const WEST = -30;
const EAST = -20;

async function drawTestCliff(page: Page, direction: 'east' | 'west'): Promise<void> {
  await page.evaluate(
    async ({ direction, lat, west, east }) => {
      const map = (window as unknown as { __ratmapMap: MLMap }).__ratmapMap;
      const style = map.getStyle().layers.find((layer) => layer.id === 'earth_cliffs');
      if (!style || style.type !== 'line') throw new Error('no cliff layer in the style');
      for (const id of ['test-cliff']) {
        if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(id)) map.removeSource(id);
      }
      const coordinates = direction === 'east' ? [[west, lat], [east, lat]] : [[east, lat], [west, lat]];
      map.addSource('test-cliff', {
        type: 'geojson',
        data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } },
      });
      map.addLayer({
        id: 'test-cliff',
        type: 'line',
        source: 'test-cliff',
        layout: style.layout,
        // Full size, whatever the zoom: the width is what sizes the teeth.
        paint: { ...style.paint, 'line-width': 10 },
      });
      await new Promise((resolve) => map.once('idle', resolve));
    },
    { direction, lat: LINE_LAT, west: WEST, east: EAST },
  );
}

/** How many pixels changed in the bands just north and just south of the line's row. */
async function changedAround(page: Page, before: Buffer, after: Buffer): Promise<{ north: number; south: number }> {
  const row = await page.evaluate(
    ({ lat, lng }) => {
      const map = (window as unknown as { __ratmapMap: MLMap }).__ratmapMap;
      const point = map.project([lng, lat]);
      const box = map.getContainer().getBoundingClientRect();
      return { x: Math.round(box.left + point.x), y: Math.round(box.top + point.y) };
    },
    { lat: LINE_LAT, lng: (WEST + EAST) / 2 },
  );
  return page.evaluate(
    async ({ before, after, row }) => {
      const pixels = async (base64: string) => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        return { width: bitmap.width, data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
      };
      const a = await pixels(before);
      const b = await pixels(after);
      const scale = a.width / window.innerWidth;
      const count = (from: number, to: number) => {
        let changed = 0;
        for (let y = Math.round((row.y + from) * scale); y < Math.round((row.y + to) * scale); y++) {
          for (let x = Math.round((row.x - 60) * scale); x < Math.round((row.x + 60) * scale); x++) {
            const at = (y * a.width + x) * 4;
            if (Math.abs(a.data[at] - b.data[at]) + Math.abs(a.data[at + 1] - b.data[at + 1]) > 30) changed++;
          }
        }
        return changed;
      };
      // The spine is within a pixel or so of the row; the teeth reach 4 px beyond it.
      return { north: count(-5, -1.5), south: count(1.5, 5) };
    },
    { before: before.toString('base64'), after: after.toString('base64'), row },
  );
}

test('cliff teeth hang on the right of the line, down the drop as OSM draws it', async ({ page }) => {
  await gotoApp(page);
  await page.evaluate(async ({ lat, lng }) => {
    const map = (window as unknown as { __ratmapMap: MLMap }).__ratmapMap;
    map.jumpTo({ center: [lng, lat], zoom: 6 });
    await new Promise((resolve) => map.once('idle', resolve));
  }, { lat: LINE_LAT, lng: (WEST + EAST) / 2 });
  const before = await page.screenshot();

  await drawTestCliff(page, 'east');
  const east = await changedAround(page, before, await page.screenshot());
  expect(east.south).toBeGreaterThan(20);
  expect(east.north).toBeLessThan(east.south / 5);

  await drawTestCliff(page, 'west');
  const west = await changedAround(page, before, await page.screenshot());
  expect(west.north).toBeGreaterThan(20);
  expect(west.south).toBeLessThan(west.north / 5);
});
