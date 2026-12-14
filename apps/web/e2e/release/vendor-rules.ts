/**
 * Vendor faults vs our faults for the release gate (owner 2026-12-14: "dont block on vendor issues").
 *
 * Bunny Stream on the shared QA/stage library is a third party: when it starts an encode ~20 min
 * late, or accepts an upload and then answers 404 for it on every try, the release must not stop.
 * A test that ran into that is annotated `vendor-degraded` and skipped; the reporter lists it under
 * "Vendor degraded (not blocking)" and the release goes on. Everything else stays a failure:
 * our API's errors, our 5xx, a Bunny encode that finished while our records still say processing,
 * a failed encode, wrong player behaviour after the encode, any assertion.
 *
 * No imports: scripts/qa/__tests__ test these with plain node (like provider-rules.ts).
 */

/** The annotation type a vendor-degraded test carries (its description: formatVendorNote). */
export const VENDOR_DEGRADED = 'vendor-degraded';

/** What Bunny itself said about one video at the end of a wait (GET /api/videos/:id/upload-status). */
export interface BunnyProbe {
  /** Our video id (Bunny's GUID never leaves api-videos; the owner's admin finds the video by ours) */
  videoId: string;
  /** True only when api-videos asked Bunny live (`encodingStatus` in the answer): our records alone prove nothing */
  live: boolean;
  /** uploading | processing | ready | failed (Bunny's state, mapped by api-videos) */
  status?: string;
  /** Bunny's encode progress, 0–100 */
  progress?: number;
}

export interface VendorNote {
  provider: 'bunny';
  /** What the test waited for, or what failed ("the processing clip", "the upload") */
  what: string;
  /**
   * encode-slow: Bunny never started/finished in the budget; upload-lost: Bunny kept losing a
   * just-created upload; provider-slow: both attempts failed while only Bunny was slow or failing
   */
  kind: 'encode-slow' | 'upload-lost' | 'provider-slow';
  /** Seconds the test waited */
  waitedS: number;
  videos: Array<{ id: string; status?: string; progress?: number }>;
  /** Short evidence (an HTTP answer, a cf-ray); never a token or a user's data */
  detail?: string;
}

/** A Playwright timeout: an action, a navigation, a wait, or an expect that ran out of time. */
function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: string; message?: string };
  return e.name === 'TimeoutError' || /Timeout:? \d+ ?ms( exceeded)?|timed out/i.test(e.message ?? '');
}

/** Bunny has not finished (and has not failed) this video, by its own live answer. */
export const bunnyStillEncoding = (p: BunnyProbe): boolean =>
  p.live && !!p.status && p.status !== 'ready' && p.status !== 'failed' && p.status !== 'deleted';

/**
 * A wait for Bunny ended in `error`. Vendor only when:
 * - the encoder is Bunny and the wait ran out of time (any other error is ours), and
 * - every video still waited for was probed, and Bunny itself (live) says it is still uploading or
 *   processing. One Bunny calls ready or failed while we still waited is ours (our sync, our
 *   listing, or a real encode failure); a probe we could not make live proves nothing: ours.
 */
export function classifyEncodeWait(error: unknown, probes: readonly BunnyProbe[], encoder = 'Bunny'): 'vendor' | 'ours' {
  if (encoder !== 'Bunny' || !isTimeoutError(error) || !probes.length) return 'ours';
  return probes.every(bunnyStillEncoding) ? 'vendor' : 'ours';
}

/**
 * Bunny losing a just-created upload, as our TUS proxy relays it (tusProxy.ts): 404/410 with the
 * proxy's "Upload failed" body (a PATCH on an upload Bunny no longer has), or the 503 the proxy
 * answers a create after Bunny lost all of its re-creates ("Upload service lost the upload",
 * cause bunny_lost_create, #2543). Our own "Upload not found" (no session), a 403, or any other
 * 5xx of ours is not this.
 */
export const isBunnyLostUpload = (status: number, body: string): boolean =>
  ((status === 404 || status === 410) && /"error"\s*:\s*"Upload failed"/.test(body)) ||
  (status === 503 && /"error"\s*:\s*"Upload service lost the upload/.test(body));

/**
 * The page's uploads failed (a timeout waiting for the upload to finish) while Bunny lost the
 * upload `lost` times. The web client re-creates a lost upload once (#2543): two or more losses
 * mean Bunny lost the retry too, a vendor fault. One loss, or none, and the failure is ours.
 */
export function classifyLostUploads(error: unknown, lost: number): 'vendor' | 'ours' {
  return isTimeoutError(error) && lost >= 2 ? 'vendor' : 'ours';
}

/**
 * Provider trouble recorded during a failed attempt (provider-retry.ts) is the vendor's only when
 * every event came from Bunny (its hosts, or our TUS proxy relaying Bunny's trouble). One slow or
 * failing answer from our own hosts and the skip stays ours (blocking).
 */
export function troubleIsVendor(trouble: ReadonlyArray<{ vendor?: boolean }>): boolean {
  return trouble.length > 0 && trouble.every((e) => e.vendor === true);
}

const PREFIX = 'bunny: ';

/** The annotation description: readable in the HTML report, parseable by the reporter. */
export function formatVendorNote(note: VendorNote): string {
  return `${PREFIX}${JSON.stringify(note)}`;
}

export function parseVendorNote(description: string | undefined): VendorNote | null {
  if (!description?.startsWith(PREFIX)) return null;
  try {
    const note = JSON.parse(description.slice(PREFIX.length)) as VendorNote;
    return note && note.provider === 'bunny' && typeof note.what === 'string' ? note : null;
  } catch {
    return null;
  }
}

/** One line for the job summary and the issue: no secrets, no user data (ids and Bunny's numbers). */
export function describeVendorNote(note: VendorNote): string {
  const videos = note.videos
    .map((v) => `${v.id}${v.status ? ` ${v.status}` : ''}${typeof v.progress === 'number' ? ` ${v.progress}%` : ''}`)
    .join(', ');
  const kind = { 'upload-lost': 'Bunny kept losing the upload', 'provider-slow': 'Bunny was slow or failing on both attempts', 'encode-slow': 'Bunny did not finish encoding' }[note.kind] ?? note.kind;
  return `${note.what}: ${kind} after ${note.waitedS} s${videos ? ` (video ${videos})` : ''}${note.detail ? `; ${note.detail}` : ''}`;
}

export interface GateRow {
  id: string;
  file: string;
  outcome: string;
  skipReasons: string[];
  encodeTimeout: boolean;
  vendorDegraded: string[];
}

export interface GateVerdict {
  /** Each one fails the run */
  errors: string[];
  /** Rows skipped for a vendor fault (not blocking) */
  vendor: GateRow[];
  /** Every required media spec was vendor-degraded: the gate proved nothing about media this run */
  mediaUnproven: boolean;
}

const fileOf = (row: GateRow) => row.file.split(':')[0] ?? '';
const isSpec = (row: GateRow, spec: string) => fileOf(row).endsWith(`/${spec}`) || fileOf(row) === spec;

/**
 * The deployed release gate (outcome-reporter.ts), on QA/stage:
 * - an `encode-timeout` (a slow-encode skip whose cause was not proven to be Bunny's) fails;
 * - a required media spec that skipped fails, unless it skipped for a vendor fault;
 * - in the full encode job (requireMedia) each required spec needs a pass, or a vendor-degraded skip.
 */
export function releaseGate(rows: readonly GateRow[], opts: { deployed: boolean; requireMedia: boolean; requiredSpecs: readonly string[] }): GateVerdict {
  const vendor = rows.filter((r) => r.outcome === 'skipped' && r.vendorDegraded.length > 0);
  if (!opts.deployed) return { errors: [], vendor, mediaUnproven: false };
  const isVendor = (r: GateRow) => vendor.includes(r);
  const blocked = rows.filter((r) => !isVendor(r) &&
    (r.encodeTimeout || (r.outcome === 'skipped' && opts.requiredSpecs.some((spec) => isSpec(r, spec)))));
  const missing = opts.requireMedia
    ? opts.requiredSpecs.filter((spec) => !rows.some((r) => isSpec(r, spec) && (r.outcome === 'expected' || isVendor(r))))
    : [];
  const required = opts.requiredSpecs.filter((spec) => rows.some((r) => isSpec(r, spec)));
  const mediaUnproven = opts.requireMedia && required.length > 0 &&
    required.every((spec) => !rows.some((r) => isSpec(r, spec) && r.outcome === 'expected'));
  return {
    errors: [
      ...blocked.map((r) => `${r.id}: ${r.skipReasons.join(' / ') || 'required media test skipped'}`),
      ...missing.map((spec) => `${spec}: no passing result in the encode job`),
    ],
    vendor,
    mediaUnproven: mediaUnproven && missing.length === 0,
  };
}
