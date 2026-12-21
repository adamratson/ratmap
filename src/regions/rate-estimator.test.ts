// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { RateEstimator } from './downloader';

const MB = 1_000_000;

/** Feed steady progress: `chunks` samples of `bytes` each, one per `seconds`. */
function steady(estimator: RateEstimator, chunks: number, bytes: number, seconds: number): number {
  let total = 0;
  let at = 0;
  estimator.update(total, at);
  for (let i = 0; i < chunks; i += 1) {
    total += bytes;
    at += seconds * 1000;
    estimator.update(total, at);
  }
  return total;
}

describe('RateEstimator', () => {
  it('reports nothing until it has settled', () => {
    const estimator = new RateEstimator();
    estimator.update(0, 0);
    estimator.update(4 * MB, 1000);

    // One sample is not an estimate. Quoting "4 hours" here and "30 seconds" a tick later
    // is how an ETA teaches people to ignore it.
    expect(estimator.bytesPerSecond).toBeNull();
    expect(estimator.secondsRemaining(4 * MB, 100 * MB)).toBeNull();
  });

  it('converges on a steady rate', () => {
    const estimator = new RateEstimator();
    steady(estimator, 8, 4 * MB, 1); // 4 MB/s

    expect(estimator.bytesPerSecond).toBeCloseTo(4 * MB, -4);
  });

  it('derives remaining time from the rate', () => {
    const estimator = new RateEstimator();
    const received = steady(estimator, 8, 4 * MB, 1); // 4 MB/s

    // 100 MB total, 32 MB done, 68 MB left at ~4 MB/s -> ~17s.
    expect(estimator.secondsRemaining(received, 100 * MB)).toBeCloseTo(17, 0);
  });

  it('tracks a slowdown instead of averaging it away', () => {
    const estimator = new RateEstimator();
    steady(estimator, 8, 8 * MB, 1); // fast: 8 MB/s
    const fast = estimator.bytesPerSecond!;

    // Same estimator, now crawling. A lifetime average would still be quoting the fast
    // rate long after the download stopped achieving it.
    let total = 64 * MB;
    let at = 8000;
    for (let i = 0; i < 12; i += 1) {
      total += 1 * MB;
      at += 1000;
      estimator.update(total, at);
    }

    expect(estimator.bytesPerSecond!).toBeLessThan(fast / 2);
  });

  it('measures bursty arrivals at their true average rate', () => {
    // The real shape of a download over HTTP/2, measured 2026-11-30: 4 MiB chunks share
    // one connection, so they land in clusters — long silences, then several close
    // together. Averaging each report's own rate read 0.13 s between two chunks as
    // 32 MB/s and quoted 7–11 MB/s for a download really running at 3.1. Here: a 4 s
    // silence, then 3 chunks 0.13 s apart, with the UI's 1 s heartbeat in between.
    const estimator = new RateEstimator();
    let total = 0;
    let at = 0;
    estimator.update(total, at);
    for (let cycle = 0; cycle < 6; cycle += 1) {
      for (let beat = 0; beat < 4; beat += 1) {
        at += 1000;
        estimator.update(total, at);
      }
      for (let landing = 0; landing < 3; landing += 1) {
        at += 130;
        total += 4 * MB;
        estimator.update(total, at);
      }
    }

    // 12 MB per 4.39 s cycle.
    const truth = (12 * MB) / 4.39;
    expect(estimator.bytesPerSecond!).toBeGreaterThan(truth * 0.5);
    expect(estimator.bytesPerSecond!).toBeLessThan(truth * 1.5);
  });

  it('keeps the bytes of reports that arrive close together', () => {
    // Bytes are now reported per block off the network, many times a second. The old
    // estimator dropped any report under 0.1 s after the last — along with its bytes.
    const estimator = new RateEstimator();
    let total = 0;
    estimator.update(0, 0);
    for (let at = 50; at <= 10_000; at += 50) {
      total += 0.1 * MB; // 2 MB/s
      estimator.update(total, at);
    }

    expect(estimator.bytesPerSecond).toBeCloseTo(2 * MB, -5);
  });

  it('lets a stall pull the rate down rather than freezing it', () => {
    const estimator = new RateEstimator();
    const received = steady(estimator, 8, 4 * MB, 1);
    const before = estimator.secondsRemaining(received, 200 * MB)!;

    // Nothing arrives; only the heartbeat reports.
    for (let i = 1; i <= 10; i += 1) estimator.update(received, 8000 + i * 1000);

    expect(estimator.bytesPerSecond!).toBeLessThan(MB);
    expect(estimator.secondsRemaining(received, 200 * MB)!).toBeGreaterThan(before * 4);
  });

  it('has no answer once there is nothing left to transfer', () => {
    const estimator = new RateEstimator();
    const received = steady(estimator, 8, 4 * MB, 1);
    expect(estimator.secondsRemaining(received, received)).toBeNull();
  });

  it('survives repeated samples with no progress', () => {
    const estimator = new RateEstimator();
    steady(estimator, 6, 4 * MB, 1);

    // A stalled transfer still emits progress events; they must not divide by zero or
    // report a nonsense rate.
    for (let i = 0; i < 5; i += 1) estimator.update(24 * MB, 6000 + i * 1000);

    expect(estimator.bytesPerSecond).toBeGreaterThan(0);
    expect(Number.isFinite(estimator.secondsRemaining(24 * MB, 100 * MB)!)).toBe(true);
  });
});
