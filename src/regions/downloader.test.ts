// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegionArtifact } from './manifest';

const opfsMocks = vi.hoisted(() => ({
  hasArtifact: vi.fn(async () => false),
  partialSize: vi.fn(async () => 0),
  appendToPartial: vi.fn(async () => {}),
  finalizePartial: vi.fn(async () => {}),
  deleteArtifact: vi.fn(async () => {}),
  listArtifactNames: vi.fn(async () => new Set<string>()),
  partialName: (filename: string) => `${filename}.part`,
}));

vi.mock('./opfs-store', () => opfsMocks);

const { DownloadCancelled, DownloadStalled, downloadArtifact, fetchChunkWithRetry } =
  await import('./downloader');

// Regression coverage for the "downloads get stuck on mobile" bug: a Range request that
// never resolves or rejects (common on flaky mobile connections — a hung TCP connection,
// not a network error) used to freeze the whole download forever, because a bare fetch()
// has no timeout of its own. fetchChunkWithRetry is the seam that fixes that, so it's
// tested directly rather than through the full downloadArtifact/OPFS stack.

function okResponse(bytes: number): Response {
  return {
    status: 206,
    arrayBuffer: async () => new ArrayBuffer(bytes),
  } as unknown as Response;
}

/**
 * A 206 whose body trickles in: `parts` blocks of `partBytes`, `gapMs` apart.
 *
 * The point of the streaming read is that total transfer time is irrelevant — only
 * silence counts — so this deliberately takes far longer overall than the stall timeout
 * while never once going quiet for that long.
 */
function tricklingResponse(parts: number, partBytes: number, gapMs: number): Response {
  let sent = 0;
  return {
    status: 206,
    body: {
      getReader: () => ({
        read: async () => {
          if (sent >= parts) return { done: true, value: undefined };
          await new Promise((resolve) => setTimeout(resolve, gapMs));
          sent += 1;
          return { done: false, value: new Uint8Array(partBytes) };
        },
      }),
    },
  } as unknown as Response;
}

/**
 * A 206 whose headers arrive and whose body then never produces a byte.
 *
 * Rejects on abort like a real body stream does — a reader that merely never settles
 * would only prove the test times out, not that the watchdog fired.
 */
function silentBodyResponse(signal: AbortSignal | null | undefined): Response {
  return {
    status: 206,
    body: {
      getReader: () => ({
        read: (): Promise<never> =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }),
      }),
    },
  } as unknown as Response;
}

/** A fetch stand-in that never settles on its own, but rejects like real fetch() does
 *  when its AbortSignal fires — that's the behaviour a stalled mobile connection needs to
 *  reproduce, since simply never resolving would only prove the test times out too. */
function hangingFetch(): typeof fetch {
  return vi.fn((_url: unknown, init?: RequestInit) => {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
    });
  }) as unknown as typeof fetch;
}

describe('fetchChunkWithRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retries a chunk stalled past the timeout instead of hanging forever', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: unknown, init?: RequestInit) => {
        call += 1;
        if (call === 1) {
          // First attempt: hangs until aborted by the timeout, like a stalled connection.
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        }
        return Promise.resolve(okResponse(1024));
      }),
    );

    const controller = new AbortController();
    const resultPromise = fetchChunkWithRetry('https://example/x.pmtiles', 'x.pmtiles', 0, 1023, controller.signal);

    // Let the first attempt's timeout fire, then its backoff delay.
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(1_000);

    const result = await resultPromise;
    expect(result.byteLength).toBe(1024);
    expect(call).toBe(2);
  });

  it('gives up after repeated stalls and says it stalled', async () => {
    vi.stubGlobal('fetch', hangingFetch());

    const controller = new AbortController();
    const resultPromise = fetchChunkWithRetry('https://example/x.pmtiles', 'x.pmtiles', 0, 1023, controller.signal);
    // Specifically DownloadStalled, not a bare AbortError: the UI tells a stalled
    // connection apart from a user's Cancel on the type alone, and reported one as the
    // other for as long as this threw whatever the abort happened to produce.
    const assertion = expect(resultPromise).rejects.toBeInstanceOf(DownloadStalled);

    // 5 attempts: timeout, backoff, timeout, backoff, ... enough ticks to exhaust retries.
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.advanceTimersByTimeAsync(8_000);
    }

    await assertion;
  });

  it('lets a slow transfer run as long as it keeps delivering bytes', async () => {
    // The regression that made large regions undownloadable on a weak signal. The old
    // timeout was a deadline on the whole chunk, so a connection that was working
    // perfectly — just slowly — had every chunk killed at 20 s and retried until the
    // attempts ran out. 40 blocks 15 s apart is 600 s of transfer, thirty times the stall
    // timeout, without ever being silent for 20 s.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => tricklingResponse(40, 1024, 15_000)),
    );

    const controller = new AbortController();
    const resultPromise = fetchChunkWithRetry(
      'https://example/x.pmtiles',
      'x.pmtiles',
      0,
      40 * 1024 - 1,
      controller.signal,
    );

    await vi.advanceTimersByTimeAsync(40 * 15_000 + 1_000);

    const result = await resultPromise;
    expect(result.byteLength).toBe(40 * 1024);
  });

  it('still gives up when the body goes quiet mid-transfer', async () => {
    // The other half of the same contract: an idle timeout must not become no timeout.
    // Headers arrive, so the request looks healthy, and then nothing ever comes.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => silentBodyResponse(init?.signal)),
    );

    const controller = new AbortController();
    const resultPromise = fetchChunkWithRetry('https://example/x.pmtiles', 'x.pmtiles', 0, 1023, controller.signal);
    const assertion = expect(resultPromise).rejects.toBeInstanceOf(DownloadStalled);

    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.advanceTimersByTimeAsync(8_000);
    }

    await assertion;
  });

  it('refuses a chunk shorter than the range asked for', async () => {
    // A short 206 would be written at the current offset and the next chunk fetched from
    // start + CHUNK_BYTES, misaligning the rest of the archive — and finalizePartial
    // would promote it as complete.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => tricklingResponse(1, 512, 0)),
    );

    const controller = new AbortController();
    const resultPromise = fetchChunkWithRetry('https://example/x.pmtiles', 'x.pmtiles', 0, 1023, controller.signal);
    const assertion = expect(resultPromise).rejects.toThrow(/Short read/);

    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(8_000);

    await assertion;
  });

  it('stops immediately on cancellation rather than waiting out a retry', async () => {
    vi.stubGlobal('fetch', hangingFetch());

    const controller = new AbortController();
    const resultPromise = fetchChunkWithRetry('https://example/x.pmtiles', 'x.pmtiles', 0, 1023, controller.signal);
    const assertion = expect(resultPromise).rejects.toBeInstanceOf(DownloadCancelled);

    await vi.advanceTimersByTimeAsync(20_000); // let the first attempt time out and start backoff
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    await assertion;
  });
});

describe('downloadArtifact', () => {
  // Mirrors downloader.ts's own tuning constants — not exported, since they're an
  // implementation detail everywhere except here, where the test needs to know exactly
  // where the old concurrency-window boundary sat.
  const CHUNK_BYTES = 4 * 1024 * 1024;
  const FETCH_CONCURRENCY = 12;

  beforeEach(() => {
    opfsMocks.hasArtifact.mockResolvedValue(false);
    opfsMocks.partialSize.mockResolvedValue(0);
    opfsMocks.appendToPartial.mockClear();
    opfsMocks.finalizePartial.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps dispatching past the first concurrency window when chunks resolve out of order', async () => {
    // Regression test for the real "stuck at 50.3 MB" bug: two separate downloads froze
    // at the exact same byte count (FETCH_CONCURRENCY × CHUNK_BYTES = 12 × 4 MiB), which
    // ruled out random network flakiness and pointed at something deterministic in the
    // pipeline itself — see downloader.ts's `fillWindow()` comment at the write site.
    //
    // Reproducing it needs the first window's chunks to resolve *out of order*: `ready`
    // only grows one entry per `Promise.race` call, so in-order resolution never lets more
    // than one entry sit ahead of the writer, and the write branch's missing `fillWindow()`
    // call never gets exposed. Real mobile networks resolve concurrent requests out of
    // order routinely (per-request latency jitter); this drives the first window's 12
    // chunks to resolve in strict reverse order, which piles all 12 into `ready` by the
    // time chunk 0 lands — the exact condition that let the writer blow through indices
    // 1..11 via the write-only branch and never dispatch chunk 12.
    const totalChunks = FETCH_CONCURRENCY + 8;
    const artifact: RegionArtifact = {
      kind: 'basemap',
      filename: 'test-region-basemap.pmtiles',
      path: 'regions/test-region/test-region-basemap.pmtiles',
      bytes: CHUNK_BYTES * totalChunks,
    };

    const resolvers: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => resolvers.push(resolve))),
    );
    opfsMocks.appendToPartial.mockResolvedValue(undefined);

    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const receivedBytes: number[] = [];
    const controller = new AbortController();
    const donePromise = downloadArtifact(artifact, controller.signal, (bytes) => receivedBytes.push(bytes));

    while (resolvers.length < FETCH_CONCURRENCY) await tick();

    // Resolve the first window in reverse order, one at a time, so each is consumed by its
    // own `Promise.race` before the next lands — exactly what piles the whole window into
    // `ready` ahead of the writer.
    for (let i = FETCH_CONCURRENCY - 1; i >= 0; i -= 1) {
      resolvers[i](okResponse(CHUNK_BYTES));
      await tick();
    }

    // Everything from here on (chunk 12+) only exists if the window kept refilling —
    // resolve it as soon as it's dispatched.
    const drainRest = (async () => {
      for (let index = FETCH_CONCURRENCY; index < totalChunks; index += 1) {
        while (resolvers.length <= index) await tick();
        resolvers[index](okResponse(CHUNK_BYTES));
      }
    })();

    await Promise.all([donePromise, drainRest]);

    expect(opfsMocks.appendToPartial).toHaveBeenCalledTimes(totalChunks);
    expect(opfsMocks.finalizePartial).toHaveBeenCalledTimes(1);
    expect(receivedBytes.at(-1)).toBe(artifact.bytes);

    // The old deadlock boundary (50,331,648 bytes, "50.3 MB") must be passed through on
    // the way to completion, never the final value.
    expect(receivedBytes).toContain(FETCH_CONCURRENCY * CHUNK_BYTES);
    expect(receivedBytes.at(-1)).not.toBe(FETCH_CONCURRENCY * CHUNK_BYTES);
  }, 10_000);

  it('reports progress as each chunk arrives, not only once a batch is finally written', async () => {
    // Regression test for "downloads jump in 50.3 MB increments" — reported *after* the
    // deadlock above was fixed, on downloads that were completing fine. Disk writes are
    // required to stay in strict offset order (C1), so whenever chunk 0 is the last of a
    // window to resolve, every other chunk in that window is already sitting in `ready`
    // and gets written in one uninterrupted burst the moment chunk 0 lands — and with the
    // worker-backed writer that burst is fast enough to look instantaneous. A progress bar
    // driven by *write* completion inherits that burst; one driven by chunk *arrival*
    // should not. This resolves the first window in reverse order (same setup as the
    // deadlock test above) and checks that progress for the early arrivals — 11, 10, ...
    // — is reported before chunk 0 ever unblocks the first write.
    const artifact: RegionArtifact = {
      kind: 'basemap',
      filename: 'test-region-basemap.pmtiles',
      path: 'regions/test-region/test-region-basemap.pmtiles',
      bytes: CHUNK_BYTES * FETCH_CONCURRENCY,
    };

    const resolvers: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => resolvers.push(resolve))),
    );
    opfsMocks.appendToPartial.mockResolvedValue(undefined);

    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const writeCountAtEachReport: number[] = [];
    const controller = new AbortController();
    const donePromise = downloadArtifact(artifact, controller.signal, () => {
      writeCountAtEachReport.push(opfsMocks.appendToPartial.mock.calls.length);
    });

    while (resolvers.length < FETCH_CONCURRENCY) await tick();

    // Reverse order, same as the deadlock test: chunk 0 (needed for the first write) is
    // the very last of the window to resolve.
    for (let i = FETCH_CONCURRENCY - 1; i >= 0; i -= 1) {
      resolvers[i](okResponse(CHUNK_BYTES));
      await tick();
    }

    await donePromise;

    // First report is the resume baseline (0), so the 11 arrivals ahead of chunk 0 are
    // entries 1..11 — every one of them must have been reported before any write happened.
    expect(writeCountAtEachReport.slice(1, FETCH_CONCURRENCY)).toEqual(
      new Array(FETCH_CONCURRENCY - 1).fill(0),
    );
  });

  describe('byte-level progress', () => {
    const artifact: RegionArtifact = {
      kind: 'basemap',
      filename: 'test-region-basemap.pmtiles',
      path: 'regions/test-region/test-region-basemap.pmtiles',
      bytes: CHUNK_BYTES,
    };
    const quarter = CHUNK_BYTES / 4;

    beforeEach(() => {
      opfsMocks.appendToPartial.mockResolvedValue(undefined);
    });

    it('reports bytes as they stream in, not only when a chunk completes', async () => {
      // Whole-chunk reporting moved progress in 4 MiB steps with nothing between them —
      // gaps of up to 5.7 s at 3 MB/s, measured 2026-11-30, with the ETA frozen meanwhile.
      vi.stubGlobal('fetch', vi.fn(async () => tricklingResponse(4, quarter, 0)));

      const reports: Array<[number, string]> = [];
      await downloadArtifact(artifact, new AbortController().signal, (bytes, source) =>
        reports.push([bytes, source]),
      );

      expect(reports[0]).toEqual([0, 'stored']);
      const transfers = reports.filter(([, source]) => source === 'transfer').map(([b]) => b);
      expect(transfers).toEqual(expect.arrayContaining([quarter, 2 * quarter, 3 * quarter]));
      expect(transfers.at(-1)).toBe(CHUNK_BYTES);
    });

    it('takes back the bytes of an attempt that failed', async () => {
      // Half a chunk arrives, then the connection drops. The retry fetches the range from
      // the start, so progress must not keep counting the half that was thrown away —
      // that would finish the bar early and the download late.
      let call = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          call += 1;
          if (call > 1) return tricklingResponse(4, quarter, 0);
          let sent = 0;
          return {
            status: 206,
            body: {
              getReader: () => ({
                read: async () => {
                  sent += 1;
                  if (sent > 2) throw new TypeError('network connection was lost');
                  return { done: false, value: new Uint8Array(quarter) };
                },
              }),
            },
          } as unknown as Response;
        }),
      );

      const transfers: number[] = [];
      await downloadArtifact(artifact, new AbortController().signal, (bytes, source) => {
        if (source === 'transfer') transfers.push(bytes);
      });

      const dropped = transfers.indexOf(2 * quarter) + 1;
      expect(transfers[dropped]).toBe(0);
      expect(transfers.at(-1)).toBe(CHUNK_BYTES);
    });

    it('marks bytes already on disk as stored, so they are not read as speed', async () => {
      opfsMocks.partialSize.mockResolvedValue(quarter);
      vi.stubGlobal('fetch', vi.fn(async () => tricklingResponse(3, quarter, 0)));

      const reports: Array<[number, string]> = [];
      await downloadArtifact(artifact, new AbortController().signal, (bytes, source) =>
        reports.push([bytes, source]),
      );

      expect(reports[0]).toEqual([quarter, 'stored']);
      expect(reports.slice(1).every(([, source]) => source === 'transfer')).toBe(true);
      expect(reports.at(-1)).toEqual([CHUNK_BYTES, 'transfer']);
    });
  });

  describe('resuming against a republished artifact', () => {
    const artifact: RegionArtifact = {
      kind: 'basemap',
      filename: 'test-region-basemap.pmtiles',
      path: 'regions/test-region/test-region-basemap.pmtiles',
      bytes: CHUNK_BYTES * 2,
    };
    const ETAG_KEY = `ratmap:part-etag:${artifact.filename}`;

    let store: Map<string, string>;
    let ranges: string[];

    beforeEach(() => {
      store = new Map();
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      });
      opfsMocks.deleteArtifact.mockClear();
      ranges = [];
    });

    /** Every chunk comes back 206 from a bucket currently holding build `etag`. */
    function bucketHolding(etag: string, onChunk?: () => void): void {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: unknown, init?: RequestInit) => {
          const range = new Headers(init?.headers).get('Range')!;
          ranges.push(range);
          onChunk?.();
          const [start, end] = range.replace('bytes=', '').split('-').map(Number);
          return {
            status: 206,
            headers: new Headers({ ETag: etag }),
            arrayBuffer: async () => new ArrayBuffer(end - start + 1),
          } as unknown as Response;
        }),
      );
    }

    it('starts again from zero rather than splicing a new build onto the old bytes', async () => {
      // Half of the old build is on disk; the bucket now holds a rebuild under the same name.
      store.set(ETAG_KEY, '"old-build"');
      opfsMocks.partialSize.mockResolvedValueOnce(CHUNK_BYTES);
      bucketHolding('"new-build"');

      await downloadArtifact(artifact, new AbortController().signal, () => {});

      expect(opfsMocks.deleteArtifact).toHaveBeenCalledWith(artifact.filename);
      // First the resumed tail, refused; then the whole file from byte 0.
      expect(ranges[0]).toBe(`bytes=${CHUNK_BYTES}-${2 * CHUNK_BYTES - 1}`);
      expect(ranges).toContain(`bytes=0-${CHUNK_BYTES - 1}`);
      expect(opfsMocks.finalizePartial).toHaveBeenCalledTimes(1);
    });

    it('resumes as before when the bucket still holds the same build', async () => {
      store.set(ETAG_KEY, '"same-build"');
      opfsMocks.partialSize.mockResolvedValueOnce(CHUNK_BYTES);
      bucketHolding('"same-build"');

      await downloadArtifact(artifact, new AbortController().signal, () => {});

      expect(opfsMocks.deleteArtifact).not.toHaveBeenCalled();
      expect(ranges).toEqual([`bytes=${CHUNK_BYTES}-${2 * CHUNK_BYTES - 1}`]);
    });

    it('records the build before the first byte is written, and forgets it once complete', async () => {
      let recordedAtFirstWrite: string | undefined;
      opfsMocks.appendToPartial.mockImplementationOnce(async () => {
        recordedAtFirstWrite = store.get(ETAG_KEY);
      });
      bucketHolding('"this-build"');

      await downloadArtifact(artifact, new AbortController().signal, () => {});

      expect(recordedAtFirstWrite).toBe('"this-build"');
      expect(store.has(ETAG_KEY)).toBe(false);
    });
  });

  it('stops every other chunk once one has failed for good', async () => {
    // A failed download used to leave the rest of the window running, each chunk carrying
    // on through its own retries for minutes, with nothing left to write what they fetched.
    vi.useFakeTimers();
    try {
      const artifact: RegionArtifact = {
        kind: 'basemap',
        filename: 'test-region-basemap.pmtiles',
        path: 'regions/test-region/test-region-basemap.pmtiles',
        bytes: CHUNK_BYTES * 4,
      };

      const others: AbortSignal[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((_url: unknown, init?: RequestInit) => {
          const range = new Headers(init?.headers).get('Range') ?? '';
          // Chunk 0 fails fast on every attempt; the rest hang until something aborts them.
          if (range.startsWith('bytes=0-')) return Promise.resolve({ status: 500 } as Response);
          others.push(init!.signal!);
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        }),
      );

      const done = downloadArtifact(artifact, new AbortController().signal, () => {});
      const assertion = expect(done).rejects.toThrow(/Expected 206/);
      // Chunk 0's five attempts and their backoff: 0.5 + 1 + 2 + 4 s.
      await vi.advanceTimersByTimeAsync(8_000);
      await assertion;

      expect(others.length).toBeGreaterThan(0);
      expect(others.every((s) => s.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('what a region looks like on disk', () => {
  const artifact = (kind: string, bytes: number): RegionArtifact => ({
    kind,
    filename: `lochaber-${kind}.pmtiles`,
    path: `regions/lochaber/lochaber-${kind}.pmtiles`,
    bytes,
  });

  const region = {
    id: 'lochaber',
    name: 'Lochaber',
    bbox: [-5.6, 56.5, -4.6, 57.1],
    totalBytes: 185_800_000,
    artifacts: [artifact('basemap', 184_000_000), artifact('sac', 1_800_000)],
  } as never;

  async function stateWith(files: string[]) {
    opfsMocks.listArtifactNames.mockResolvedValue(new Set(files));
    const { regionStatuses } = await import('./downloader');
    return (await regionStatuses([region])).get('lochaber')!;
  }

  it('calls a region with every artifact downloaded', async () => {
    const disk = await stateWith(['lochaber-basemap.pmtiles', 'lochaber-sac.pmtiles']);

    expect(disk.state).toBe('downloaded');
    expect(disk.missingBytes).toBe(0);
  });

  it('calls a whole missing artifact an update, not an interrupted download', async () => {
    // The catalogue published SAC grades after this region was downloaded. Nothing here
    // is half-written; there is simply something new to add.
    const disk = await stateWith(['lochaber-basemap.pmtiles']);

    expect(disk.state).toBe('update');
    expect(disk.missingBytes).toBe(1_800_000);
    expect(disk.present.map((a) => a.kind)).toEqual(['basemap']);
  });

  it('calls a half-written file a resumable download', async () => {
    const disk = await stateWith(['lochaber-basemap.pmtiles', 'lochaber-sac.pmtiles.part']);

    // A `.part` is the one thing that distinguishes "this download stopped mid-file"
    // from "the catalogue moved on".
    expect(disk.state).toBe('partial');
  });

  it('reports nothing on disk as absent', async () => {
    const disk = await stateWith([]);

    expect(disk.state).toBe('absent');
    expect(disk.present).toEqual([]);
    expect(disk.missingBytes).toBe(185_800_000);
  });
});
