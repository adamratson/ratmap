import { artifactUrl, type Region, type RegionArtifact } from './manifest';
import { WakeLock } from '../app/wake-lock';
import {
  deleteArtifact,
  finalizePartial,
  hasArtifact,
  listArtifactNames,
  partialName,
  partialSize,
} from './opfs-store';
import { openPartialWriter } from './opfs-writer';

// C12 baseline: chunked, resumable, holds a Screen Wake Lock while running.
//
// On iOS there is no Background Fetch and no Background Sync, so a multi-hundred-MB
// download only progresses while the app is foregrounded — it *will* be interrupted, so
// resume is mandatory rather than a nicety. The Background Fetch enhancement (Chromium)
// is deliberately not built here: the plan says build the baseline first and never let
// the enhancement become a second code path of equal weight.

/** Range size per request. Small enough to make interruption cheap, large enough to keep
 *  request overhead irrelevant against a ~20 MB artifact. */
const CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * How many chunks may be outstanding at once — in flight plus fetched-but-not-yet-written.
 *
 * Concurrency is where nearly all the download speed is. Measured against Krystal on one
 * connection (2026-09-04, identical 37 MB artifact): 1-way 2.73 MB/s, 4-way 3.58, 8-way
 * 5.06, 12-way 7.22, against a Cloudflare-edge control of 9.57 on the same link at the
 * same moment. So a plain object store at 12-way reaches ~75% of a CDN — most of what
 * looked like a "we need a CDN" problem was just under-parallelised fetching. Civo and
 * Scaleway benchmarked within noise of these numbers, so this is not Krystal-specific.
 *
 * (An earlier version of this comment cited ~1.5 MB/s single-stream and claimed
 * diminishing returns past 4. Those measurements were taken through a VPN tunnel that
 * held the default route, which halved everything and flattened the differences.)
 *
 * The ceiling is memory, not the network: this bounds *total* outstanding work, so peak
 * usage is FETCH_CONCURRENCY × CHUNK_BYTES = 48 MB of ArrayBuffers. That is the number to
 * weigh if downloads start failing on memory-constrained phones — it is the reason this
 * caps total outstanding rather than just in-flight requests.
 */
const FETCH_CONCURRENCY = 12;

/**
 * How long a chunk may go with **no bytes arriving at all** before it's treated as
 * stalled and retried.
 *
 * A `fetch()` with no timeout only ends via error or the caller's own abort — it does not
 * time out on its own. On mobile that gap matters: a cell-tower handoff, a Wi-Fi↔cellular
 * switch, or iOS briefly suspending network on backgrounding can leave a request neither
 * resolving nor rejecting. Because chunks are only ever written to OPFS in strict offset
 * order (`nextToWrite` below), one such hang doesn't just lose a chunk — it permanently
 * freezes the whole artifact at that byte offset, with nothing to show for it: no error,
 * no retry, progress just stops advancing.
 *
 * This is an *idle* timeout, deliberately: it measures silence, not elapsed time. It was
 * originally a deadline on the whole chunk transfer, which cannot tell a hung connection
 * from a merely slow one — and killed both. At 4 MiB a chunk, a 20 s deadline demands
 * 210 kB/s sustained *per chunk*, and with FETCH_CONCURRENCY splitting the link that is
 * ~20 Mbit/s aggregate before any chunk can finish at all. Measured on an emulated (but
 * otherwise healthy) connection: at 1 Mbit/s a 16 MB region transferred **zero bytes in
 * 110 s** before giving up, and at 10 Mbit/s a 75 MB region crawled to 16.8 MB and then
 * gave up — every chunk aborted mid-transfer and retried from scratch, each retry
 * discarding megabytes of good data and starving the chunks still running. Users on a
 * weak signal — i.e. exactly the people downloading maps before going somewhere remote —
 * could never finish a large region.
 */
const CHUNK_STALL_TIMEOUT_MS = 20_000;

/** Chunk attempts before giving up and failing the whole download. */
const MAX_CHUNK_ATTEMPTS = 5;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DownloadCancelled());
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DownloadCancelled());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface DownloadProgress {
  regionId: string;
  /** Bytes stored for this region so far, across all its artifacts. */
  receivedBytes: number;
  totalBytes: number;
  /** The artifact currently transferring, for UI detail. */
  currentArtifact: string | null;
  done: boolean;
  /** Smoothed transfer rate. Null until there is enough signal to be worth showing. */
  bytesPerSecond: number | null;
  /** Seconds remaining at the current rate. Null when no rate is available yet. */
  etaSeconds: number | null;
}

export type ProgressListener = (progress: DownloadProgress) => void;

/**
 * Shortest stretch of time measured as one rate sample. Reports closer together than this
 * are accumulated into the current window, never discarded.
 */
const RATE_WINDOW_MS = 1_000;
/**
 * How quickly the estimate forgets: a sample's influence falls to 1/e after this long.
 * Weighted by elapsed time, not by sample count, so irregular windows count fairly.
 */
const RATE_TIME_CONSTANT_MS = 5_000;
/** Rate windows required before quoting an ETA at all. */
const SETTLE_SAMPLES = 3;

/**
 * Exponentially-weighted transfer rate, for the ETA.
 *
 * A lifetime average is the obvious approach and the wrong one here: throughput against
 * the bucket genuinely swings about 2x minute to minute (measured across providers
 * 2026-09-04), so a lifetime average keeps quoting a speed the download stopped achieving
 * ten minutes ago, and an ETA that only ever drifts upward reads as broken.
 *
 * Measures **bytes over time windows**, not a rate per report. It used to average each
 * report's own instantaneous rate, and that is biased high whenever reports arrive
 * unevenly — which, with 4 MiB chunks multiplexed over one HTTP/2 connection, they always
 * did: two chunks landing 0.13 s apart counted as one 32 MB/s sample, weighted the same as
 * the 4 s gap before them. Reports under 0.1 s apart were dropped *with their bytes*.
 * Measured 2026-11-30 on a 141 MB region that really ran at 3.1 MB/s: it quoted
 * 7–11 MB/s and a finish 20–25 s early. Here, bytes are only ever summed and divided by
 * the time they took, so a burst and the wait before it average out to the true rate.
 *
 * Only *transferred* bytes go in. A resumed partial or an artifact already on disk is
 * not throughput, and the caller keeps it out (see `downloadRegion`) rather than this
 * guessing at which jumps were real.
 *
 * Reports null rather than a guess until it has settled. An estimate that opens at "4
 * hours" and collapses to "30 seconds" once the window fills is worse than showing
 * nothing — it is the same crying-wolf failure C1 warns about for the detail notice, and
 * on a download people are deciding whether to sit and wait for, it matters more.
 */
export class RateEstimator {
  private windowAt: number | null = null;
  private windowBytes = 0;
  private rate: number | null = null;
  private samples = 0;

  /**
   * @param bytes absolute bytes transferred so far — never an increment.
   *
   * Call it on a timer as well as on progress: a window with no bytes in it is a real
   * sample of zero, which is how a stall shows up as a growing ETA instead of a frozen one.
   */
  update(bytes: number, now: number): void {
    if (this.windowAt === null) {
      this.windowAt = now;
      this.windowBytes = bytes;
      return;
    }

    const elapsed = now - this.windowAt;
    if (elapsed < RATE_WINDOW_MS) return;

    const instant = Math.max(0, bytes - this.windowBytes) / (elapsed / 1000);
    const weight = 1 - Math.exp(-elapsed / RATE_TIME_CONSTANT_MS);
    this.rate = this.rate === null ? instant : weight * instant + (1 - weight) * this.rate;
    this.samples += 1;
    this.windowAt = now;
    this.windowBytes = bytes;
  }

  /** Null until settled, so callers can render "calculating" rather than a wild guess. */
  get bytesPerSecond(): number | null {
    return this.samples >= SETTLE_SAMPLES ? this.rate : null;
  }

  secondsRemaining(receivedBytes: number, totalBytes: number): number | null {
    const rate = this.bytesPerSecond;
    const remaining = totalBytes - receivedBytes;
    if (rate === null || rate <= 0 || remaining <= 0) return null;
    return remaining / rate;
  }
}

export class DownloadCancelled extends Error {
  constructor() {
    super('Download cancelled');
    this.name = 'DownloadCancelled';
  }
}

/**
 * A chunk that stopped transferring — nothing arrived for {@link CHUNK_STALL_TIMEOUT_MS},
 * on every attempt.
 *
 * A distinct type because otherwise this is indistinguishable from a deliberate cancel:
 * aborting a fetch rejects with a DOMException named `AbortError` whichever of the two
 * fired it, and the regions sheet reported any AbortError as "Paused — progress is kept",
 * the same words a user's own Cancel produces. A connection dying therefore looked like
 * the user had stopped the download themselves, with no error anywhere.
 */
export class DownloadStalled extends Error {
  constructor(filename: string, start: number) {
    super(
      `${filename} stopped transferring at byte ${start}: nothing received for ` +
        `${CHUNK_STALL_TIMEOUT_MS / 1000}s across ${MAX_CHUNK_ATTEMPTS} attempts.`,
    );
    this.name = 'DownloadStalled';
  }
}

/**
 * The object behind an artifact's URL is no longer the one this download started on.
 *
 * Basemap and terrain carry no version in their filename (tools/cmd/build-manifest), so a
 * rebuilt one is republished under the *same* name. Resume appends at
 * the `.part` file's length, so a rebuild landing between two sessions of one download
 * would otherwise be spliced onto the old build's bytes and promoted as a complete
 * archive: the right size, internally wrong, and silent (C1).
 */
export class ArtifactChanged extends Error {
  constructor(filename: string) {
    super(`${filename} was republished while it was downloading.`);
    this.name = 'ArtifactChanged';
  }
}

/**
 * Which build of an artifact a download is committed to, by its ETag.
 *
 * `etag` starts as whatever the `.part` file was begun with (null for a fresh start, or a
 * partial from before this was recorded), and the first chunk to arrive fills it in.
 */
export interface ArtifactIdentity {
  etag: string | null;
}

/** A usable ETag, or null. Weak validators say "equivalent", not "same bytes". */
function strongEtag(value: string | null | undefined): string | null {
  return value && !value.startsWith('W/') ? value : null;
}

/**
 * @param onBytes called every time the connection proves it is still alive — on the
 *   response headers, and on each block of body bytes — with how many body bytes of this
 *   chunk have arrived so far. Resets the caller's stall watchdog, which is what lets a
 *   slow transfer run as long as it needs to, and drives byte-level progress.
 */
async function fetchChunk(
  url: string,
  filename: string,
  start: number,
  end: number,
  signal: AbortSignal,
  onBytes: (received: number) => void,
  identity?: ArtifactIdentity,
): Promise<ArrayBuffer> {
  const response = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    signal,
  });

  // Headers are already proof the connection is alive, before a single body byte lands.
  onBytes(0);

  // 206 is the expected success. A 200 means the server ignored the Range header and is
  // sending the whole file — writing that at a non-zero offset would corrupt the
  // archive, so refuse rather than produce a broken map.
  if (response.status !== 206) {
    throw new Error(
      `Expected 206 Partial Content for ${filename}, got ${response.status}. ` +
        'The storage bucket may not support range requests.',
    );
  }

  // Compared on the response rather than sent as `If-Range`: that header is not
  // CORS-safelisted, so it would add a preflight Krystal's fixed CORS policy was never
  // checked against. The ETag itself is exposed (verified 2026-09-23: strong, and
  // identical across ranges of one object).
  const etag = strongEtag(response.headers?.get('ETag'));
  if (identity && etag) {
    if (identity.etag === null) identity.etag = etag;
    else if (identity.etag !== etag) throw new ArtifactChanged(filename);
  }

  const expected = end - start + 1;

  // Read the body as a stream rather than with `arrayBuffer()`. Both produce the same
  // bytes, but `arrayBuffer()` is one opaque await that reports nothing until the whole
  // chunk has landed — so the watchdog above it cannot tell "still downloading, slowly"
  // from "died silently", which is the entire bug this streaming exists to fix.
  //
  // Allocated once, up front, and filled in place: accumulating parts and concatenating
  // afterwards would briefly hold two copies of every in-flight chunk, doubling the
  // FETCH_CONCURRENCY × CHUNK_BYTES memory ceiling that bounds this whole design.
  const body = response.body;
  if (!body) {
    // No streaming body — a test double, or some exotic environment. Fall back to
    // buffering, accepting that the watchdog degrades to a whole-transfer deadline here.
    const buffered = await response.arrayBuffer();
    onBytes(buffered.byteLength);
    return checkedChunk(buffered, expected, filename, start);
  }

  const reader = body.getReader();
  const chunk = new Uint8Array(expected);
  let received = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    if (received + value.byteLength > expected) {
      throw new Error(
        `${filename} sent more than the ${expected} bytes requested at offset ${start}`,
      );
    }
    chunk.set(value, received);
    received += value.byteLength;
    onBytes(received);
  }

  return checkedChunk(chunk.buffer.slice(0, received), expected, filename, start);
}

/**
 * Refuse a chunk that isn't the length the range asked for.
 *
 * A short 206 would otherwise be written at the current offset and the *next* chunk
 * fetched from `start + CHUNK_BYTES` of the source — quietly misaligning everything after
 * it, and `finalizePartial` would promote the result as a complete archive. Same
 * principle as C1: fail loudly rather than hand someone a map that is wrong.
 */
function checkedChunk(
  chunk: ArrayBuffer,
  expected: number,
  filename: string,
  start: number,
): ArrayBuffer {
  if (chunk.byteLength === 0) {
    throw new Error(`Empty chunk for ${filename} at offset ${start}`);
  }
  if (chunk.byteLength !== expected) {
    throw new Error(
      `Short read for ${filename} at offset ${start}: got ${chunk.byteLength} of ` +
        `${expected} bytes`,
    );
  }
  return chunk;
}

/**
 * `fetchChunk`, but bounded by `CHUNK_TIMEOUT_MS` and retried on both timeout and ordinary
 * network failure — a flaky mobile connection produces both, and treating only one as
 * recoverable would still stall the whole download on the other.
 *
 * The timeout is a *derived* AbortController, not the caller's `signal` — the caller's
 * signal means "cancel", the timeout's means "try again", and collapsing them would turn
 * every retry into a permanent cancellation.
 *
 * @param onTransfer how many bytes of this chunk the current attempt holds, as they
 *   arrive. Goes back to 0 when an attempt fails: a retry starts the range from scratch,
 *   so the bytes the failed attempt received are no longer progress.
 */
export async function fetchChunkWithRetry(
  url: string,
  filename: string,
  start: number,
  end: number,
  signal: AbortSignal,
  identity?: ArtifactIdentity,
  onTransfer?: (received: number) => void,
): Promise<ArrayBuffer> {
  for (let attempt = 1; ; attempt += 1) {
    if (signal.aborted) throw new DownloadCancelled();

    const attemptController = new AbortController();
    const onOuterAbort = () => attemptController.abort();
    signal.addEventListener('abort', onOuterAbort);

    // Re-armed on every sign of life rather than set once, so the deadline is on silence
    // and not on the transfer. `stalled` records that *we* aborted: an AbortError alone
    // cannot say whether it came from this watchdog or from the user pressing Cancel.
    let stalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watchdog = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        attemptController.abort();
      }, CHUNK_STALL_TIMEOUT_MS);
    };
    watchdog();
    const alive = (received: number): void => {
      watchdog();
      onTransfer?.(received);
    };

    try {
      return await fetchChunk(url, filename, start, end, attemptController.signal, alive, identity);
    } catch (err) {
      onTransfer?.(0);
      if (signal.aborted) throw new DownloadCancelled();
      // Not a flaky connection: asking again gets the same new build.
      if (err instanceof ArtifactChanged) throw err;
      const failure = stalled ? new DownloadStalled(filename, start) : err;
      if (attempt >= MAX_CHUNK_ATTEMPTS) throw failure;
      // Exponential backoff so a genuinely down connection doesn't hammer the bucket with
      // immediate retries — capped well under CHUNK_STALL_TIMEOUT_MS.
      await sleep(Math.min(500 * 2 ** (attempt - 1), 8_000), signal);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onOuterAbort);
    }
  }
}

/**
 * How a progress report came about. `stored` is bytes that were already on disk —
 * a resumed `.part`, or a whole artifact a previous download finished — and so say
 * nothing about how fast the connection is. `transfer` is bytes arriving now.
 */
export type ProgressSource = 'stored' | 'transfer';

/**
 * @param onProgress called with the *absolute* number of bytes received for this
 *   artifact so far — never an increment. Resume makes increments easy to double-count.
 *
 *   Driven by bytes arriving off the network, not by whole chunks and not by disk writes:
 *   see the comment in `downloadArtifactOnce` for why. Called once per block of body
 *   bytes, so far too often to render from directly — `downloadRegion` throttles it.
 *
 *   Can go back down: a chunk attempt that fails gives back what it had received, and an
 *   artifact republished mid-download restarts from zero, once.
 */
export async function downloadArtifact(
  artifact: RegionArtifact,
  signal: AbortSignal,
  onProgress: (bytesReceived: number, source: ProgressSource) => void,
): Promise<void> {
  try {
    await downloadArtifactOnce(artifact, signal, onProgress);
  } catch (err) {
    if (!(err instanceof ArtifactChanged)) throw err;
    // The bytes already on disk belong to a build that no longer exists, so none of them
    // are worth keeping. Once only: a second change mid-download is reported, not chased.
    await deleteArtifact(artifact.filename);
    forgetPartialEtag(artifact.filename);
    await downloadArtifactOnce(artifact, signal, onProgress);
  }
}

// The ETag a `.part` file was begun with, kept beside it so a resume in a later session
// can tell whether the bucket still holds the same build. A few bytes per partial, so
// localStorage, like the cached manifest.
const PART_ETAG_KEY = 'ratmap:part-etag:';

function loadPartialEtag(filename: string): string | null {
  try {
    return localStorage.getItem(PART_ETAG_KEY + filename);
  } catch {
    return null;
  }
}

function savePartialEtag(filename: string, etag: string): void {
  try {
    localStorage.setItem(PART_ETAG_KEY + filename, etag);
  } catch {
    // Unrecorded, a later resume just goes unchecked — as every resume did before this.
  }
}

function forgetPartialEtag(filename: string): void {
  try {
    localStorage.removeItem(PART_ETAG_KEY + filename);
  } catch {
    // Nothing to do.
  }
}

async function downloadArtifactOnce(
  artifact: RegionArtifact,
  signal: AbortSignal,
  onProgress: (bytesReceived: number, source: ProgressSource) => void,
): Promise<void> {
  if (await hasArtifact(artifact.filename)) {
    onProgress(artifact.bytes, 'stored');
    return;
  }

  let offset = await partialSize(artifact.filename);

  // A partial larger than the expected size means the manifest changed under us (a
  // rebuilt artifact). Start clean rather than splice two different files together.
  if (offset > artifact.bytes) {
    await deleteArtifact(artifact.filename);
    offset = 0;
  }

  // Resuming commits to the build the `.part` was begun with; a fresh start commits to
  // whichever build answers first. A partial begun before ETags were recorded has none,
  // and resumes unchecked, as it always did.
  if (offset === 0) forgetPartialEtag(artifact.filename);
  const identity: ArtifactIdentity = { etag: offset > 0 ? loadPartialEtag(artifact.filename) : null };
  let savedEtag = identity.etag;

  // Progress is bytes off the network, independent of `offset` (bytes actually written):
  // `landed` for whole chunks that have arrived, plus whatever each chunk still in flight
  // has received so far.
  //
  // Counting partial chunks is the point. Reporting only whole 4 MiB chunks made progress
  // move in steps with nothing between them, and over HTTP/2 every in-flight chunk shares
  // one connection, so they advance together and land in clusters: measured 2026-11-30 at
  // 3 MB/s, gaps of up to 5.7 s with the bar and ETA frozen. On a slow phone connection
  // the first chunks of a window can take most of a minute to land.
  let landed = offset;
  const inProgress = new Map<number, number>();
  const report = (): void => {
    let total = landed;
    for (const bytes of inProgress.values()) total += bytes;
    onProgress(total, 'transfer');
  };
  onProgress(landed, 'stored');

  const url = artifactUrl(artifact);

  // Chunks still to fetch, as their start offsets, in file order.
  const starts: number[] = [];
  for (let s = offset; s < artifact.bytes; s += CHUNK_BYTES) starts.push(s);

  // Fetches run concurrently and can resolve out of order, but they are only ever
  // committed to OPFS in strict offset order (`nextToWrite`) — resolved chunks that arrive
  // early just wait in `ready`. That's what keeps `partialSize()` an honest contiguous
  // prefix: a crash mid-batch can only ever leave the file exactly as far along as the
  // original serial version would have, never with a gap in the middle that a later resume
  // would silently treat as real data (C1).
  //
  // `ready` counts against the concurrency budget as well as `inFlight`. Bounding only the
  // in-flight requests would let one stalled chunk pile every subsequent chunk up in
  // memory — each completion dispatching a replacement while nothing drains — so a slow
  // chunk 3 could buffer the rest of a multi-GB artifact into ArrayBuffers.
  let nextToDispatch = 0;
  let nextToWrite = 0;
  const inFlight = new Map<number, Promise<ArrayBuffer>>();
  const ready = new Map<number, ArrayBuffer>();

  // The chunks' own signal: the caller's cancel, plus this function giving up. When one
  // chunk fails for good, the rest must stop too. They used to be "left to settle on their
  // own", which meant up to FETCH_CONCURRENCY - 1 retry loops carrying on for minutes after
  // the download had already failed: spending a weak connection on bytes nobody would
  // write, and competing with the fresh download a tap on Resume starts.
  const chunks = new AbortController();
  const cancelChunks = (): void => chunks.abort();
  signal.addEventListener('abort', cancelChunks, { once: true });

  const outstanding = (): number => inFlight.size + ready.size;

  const dispatch = (index: number): void => {
    const start = starts[index];
    const end = Math.min(start + CHUNK_BYTES, artifact.bytes) - 1;
    inFlight.set(
      index,
      fetchChunkWithRetry(url, artifact.filename, start, end, chunks.signal, identity, (bytes) => {
        inProgress.set(index, bytes);
        report();
      }),
    );
  };

  const fillWindow = (): void => {
    while (nextToDispatch < starts.length && outstanding() < FETCH_CONCURRENCY) {
      dispatch(nextToDispatch);
      nextToDispatch += 1;
    }
  };

  // One writer for the whole artifact. It holds an exclusive lock on the `.part` file, so
  // it has to be released before finalizePartial() can rename it — hence the finally.
  // Opened before any fetch is dispatched, so a writer that fails to open strands nothing.
  let writer: Awaited<ReturnType<typeof openPartialWriter>>;
  try {
    writer = await openPartialWriter(artifact.filename);
  } catch (err) {
    signal.removeEventListener('abort', cancelChunks);
    throw err;
  }

  try {
    fillWindow();

    while (nextToWrite < starts.length) {
      if (signal.aborted) throw new DownloadCancelled();

      if (!ready.has(nextToWrite)) {
        // A rejection here (abort, bad status, network error) propagates out of this
        // function, and the finally below stops every other chunk still running.
        const [doneIndex, chunk] = await Promise.race(
          [...inFlight.entries()].map(async ([index, pending]) => [index, await pending] as const),
        );
        inFlight.delete(doneIndex);
        ready.set(doneIndex, chunk);

        // Progress counts arrival off the network, never the write below. Chunks land in
        // `ready` in whatever order the network delivers them, but C1 requires disk writes
        // to stay in strict offset order — so whenever a low-index chunk is the last of a
        // batch to resolve, every other chunk in that batch is already sitting in `ready`,
        // and the write loop below drains all of them in one uninterrupted burst once it
        // finally can. A progress bar driven by *write* completion visibly teleports by
        // however much piled up — a whole FETCH_CONCURRENCY window (50.3 MB), routinely.
        //
        // The bytes were already counted as they streamed in, so this moves them from
        // in-flight to landed without changing the total.
        //
        // Taken here, before the writer can transfer the buffer and zero its byteLength.
        landed += chunk.byteLength;
        inProgress.delete(doneIndex);
        report();

        fillWindow();
        continue;
      }

      const chunk = ready.get(nextToWrite)!;
      ready.delete(nextToWrite);
      // The writer reports the length: it may have transferred the buffer, which leaves
      // `chunk.byteLength` reading 0 here. Only `offset` (the write position) needs it —
      // `landed` was already taken above, before the transfer could zero it out.
      //
      // The ETag is recorded before the first byte lands, so no `.part` exists that a
      // later session cannot check against the bucket.
      if (identity.etag !== null && identity.etag !== savedEtag) {
        savePartialEtag(artifact.filename, identity.etag);
        savedEtag = identity.etag;
      }
      offset += await writer.append(chunk, offset);
      nextToWrite += 1;

      // Writing out of `ready` frees a concurrency slot the same as a fetch resolving does
      // — skip this and the window never refills once the writer catches up to a batch
      // that resolved faster than it could be drained, which stalls forever the moment
      // `inFlight` and `ready` are both empty: `Promise.race([])` never settles. That dead
      // end lands at exactly FETCH_CONCURRENCY × CHUNK_BYTES every time, not at some
      // network-dependent point, which is what "stuck at the same byte count on different
      // downloads" was.
      fillWindow();
    }
  } finally {
    signal.removeEventListener('abort', cancelChunks);
    // A no-op on success, where nothing is left in flight. On failure it stops the rest,
    // and their rejections are swallowed here: they are the consequence of the error
    // already propagating, not news.
    chunks.abort();
    for (const pending of inFlight.values()) pending.catch(() => {});
    await writer.close();
  }

  await finalizePartial(artifact.filename);
  forgetPartialEtag(artifact.filename);
}

/**
 * How many region downloads are running right now.
 *
 * Read by the app-update controller (src/app/update.ts) to hold a reload back. A reload here
 * aborts an in-flight multi-hundred-MB transfer, and C12 means nothing carries it on in
 * the background — on iOS there is no Background Fetch and no Background Sync. Resume
 * would recover the bytes already on disk, but interrupting someone's download to ship a
 * routine deploy is not a trade worth making.
 */
let inFlight = 0;

export function downloadsInFlight(): number {
  return inFlight;
}

/**
 * Download every artifact a region declares. Resumes from whatever is already in OPFS.
 * Iterates `region.artifacts` rather than known names, so a new artifact kind needs no
 * change here (C16).
 */
export async function downloadRegion(
  region: Region,
  options: { signal: AbortSignal; onProgress?: ProgressListener },
): Promise<void> {
  inFlight += 1;
  const wakeLock = new WakeLock();
  await wakeLock.acquire();

  const progress: DownloadProgress = {
    regionId: region.id,
    receivedBytes: 0,
    totalBytes: region.totalBytes,
    currentArtifact: null,
    done: false,
    bytesPerSecond: null,
    etaSeconds: null,
  };

  const rate = new RateEstimator();
  // Bytes that crossed the network in this session, for the rate alone. Kept apart from
  // `receivedBytes` because that one jumps when a resumed partial or an already-finished
  // artifact is counted in, and a jump is not throughput.
  let transferred = 0;
  let lastEmitAt = -Infinity;

  // Monotonic, not Date.now(): a clock adjustment part-way through a multi-hundred-MB
  // download would otherwise show up as a negative or enormous interval.
  const emit = (force = false): void => {
    const now = performance.now();
    rate.update(transferred, now);
    if (!force && now - lastEmitAt < PROGRESS_INTERVAL_MS) return;
    lastEmitAt = now;
    progress.bytesPerSecond = rate.bytesPerSecond;
    progress.etaSeconds = rate.secondsRemaining(progress.receivedBytes, progress.totalBytes);
    options.onProgress?.({ ...progress });
  };

  // Progress only arrives with bytes, so on a stalled connection nothing would ever say
  // so: the ETA would sit on the last thing it quoted. Ticking keeps the clock moving —
  // an empty second is a real sample of zero, and the ETA grows the way the wait does.
  const heartbeat = setInterval(() => emit(true), HEARTBEAT_MS);

  try {
    let completedBytes = 0;

    for (const artifact of region.artifacts) {
      progress.currentArtifact = artifact.kind;
      let artifactBytes = 0;

      await downloadArtifact(artifact, options.signal, (bytesReceived, source) => {
        // A failed attempt gives its bytes back (negative), but they did cross the wire,
        // so they stay counted for the rate.
        if (source === 'transfer') transferred += Math.max(0, bytesReceived - artifactBytes);
        artifactBytes = bytesReceived;
        progress.receivedBytes = completedBytes + bytesReceived;
        emit();
      });

      completedBytes += artifact.bytes;
      progress.receivedBytes = completedBytes;
      emit(true);
    }

    progress.currentArtifact = null;
    progress.done = true;
    progress.etaSeconds = null;
    options.onProgress?.({ ...progress });
  } finally {
    clearInterval(heartbeat);
    inFlight -= 1;
    await wakeLock.release();
  }
}

/**
 * Least time between progress updates sent to the UI. Bytes are reported per block off
 * the network, often a hundred times a second; nobody reads a label that fast, and each
 * one is a DOM write.
 */
const PROGRESS_INTERVAL_MS = 250;

/** How often progress is re-sent when no bytes arrive, so a stall is visible. */
const HEARTBEAT_MS = 1_000;

export async function deleteRegion(region: Region): Promise<void> {
  for (const artifact of region.artifacts) {
    await deleteArtifact(artifact.filename);
  }
}

/**
 * What a region looks like on this device.
 *
 * `update` is the case the catalogue creates rather than the user: every artifact this
 * device holds is complete, and the region has simply gained one it does not have — SAC
 * grades arriving for a region downloaded before they existed (C16 makes that additive
 * and therefore routine). Distinguished from `partial` because they call for opposite
 * words: `partial` means an interrupted download to resume, `update` means an intact
 * download with something new to add.
 *
 * The two are told apart by whether a half-written `.part` file exists, which is honest
 * about what is on disk but cannot read minds: a download interrupted exactly between two
 * artifacts also lands here. Both are served correctly by fetching what is missing, so
 * that ambiguity costs a slightly odd word in a narrow case, not wrong behaviour.
 */
export type RegionState = 'absent' | 'partial' | 'update' | 'downloaded';

export interface RegionDiskState {
  state: RegionState;
  /**
   * The region's artifacts actually present in OPFS, in manifest order.
   *
   * Callers must render and measure from *these*, never from `region.artifacts`: the
   * manifest describes what the catalogue publishes, which after a catalogue update is
   * not the same set as what this phone holds.
   */
  present: RegionArtifact[];
  /** Bytes a download still has to fetch. Ignores partial progress within an artifact. */
  missingBytes: number;
}

/**
 * The state of many regions from a single directory listing.
 *
 * Asking per region is the same question repeated once per artifact; across a global
 * catalogue that is thousands of OPFS lookups, run on the startup path. Callers holding a
 * list — the catalogue sheet, the startup restore — ask here so the listing is read once.
 */
export async function regionStatuses(regions: Region[]): Promise<Map<string, RegionDiskState>> {
  const present = await listArtifactNames();
  return new Map(regions.map((region) => [region.id, statusFrom(region, present)]));
}

function statusFrom(region: Region, present: Set<string>): RegionDiskState {
  const complete: RegionArtifact[] = [];
  let halfWritten = 0;
  let missingBytes = 0;

  for (const artifact of region.artifacts) {
    if (present.has(artifact.filename)) {
      complete.push(artifact);
      continue;
    }
    missingBytes += artifact.bytes;
    if (present.has(partialName(artifact.filename))) halfWritten += 1;
  }

  const state: RegionState =
    complete.length === region.artifacts.length
      ? 'downloaded'
      : halfWritten > 0
        ? 'partial'
        : complete.length > 0
          ? 'update'
          : 'absent';

  return { state, present: complete, missingBytes };
}
