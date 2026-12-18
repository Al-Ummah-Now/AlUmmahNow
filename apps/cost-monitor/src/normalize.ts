/**
 * GraphQL groups → one row per resource-hour (ops_hourly). Rows whose
 * script/bucket/database/queue is not in the manifest are dropped here, in
 * memory, before anything is written (docs/cost-monitoring/README.md §3.2).
 */
import type { ManifestIndex, Resource } from './manifest';
import { MP4_OBJECTS, type OpsResponse } from './graphql';
import { LOG_EVENTS_PER_REQUEST } from '@al-ummah/shared-types';

export const METRICS = [
  'requests',
  'errors',
  'cpu_p50',
  'cpu_p99',
  'latency_p50',
  'latency_p99',
  'reads',
  'writes',
  'bytes',
  'stored_bytes',
  'objects',
  'backlog_avg',
  'backlog_max',
  'gb_seconds',
  /** Workers CPU time as billed (sum, ms). */
  'cpu_ms',
  /** KV list and delete operations (also counted in writes; billed with their own allowances). */
  'kv_lists',
  'kv_deletes',
  /** Workers Logs events, estimated: requests x logs sampling rate x LOG_EVENTS_PER_REQUEST. */
  'log_events',
  /** Requests of Workers with Logpush on. */
  'logpush_requests',
  /** Durable Objects, SQLite backend: rows read and written. */
  'rows_read',
  'rows_written',
  /** Durable Objects, key-value backend: delete requests. */
  'deletes',
  /** Durable Objects SQL stored data (stored_bytes is the key-value backend's). */
  'sql_stored_bytes',
  /** Images binding transformations of a Worker (billable events). */
  'image_transforms',
] as const;
export type Metric = (typeof METRICS)[number];

export interface OpsRow {
  hour: string;
  resource: Resource;
  values: Partial<Record<Metric, number>>;
}

/** R2 Class A (mutating and list) operations; the rest that cost anything are Class B. Deletes are free. */
const R2_CLASS_A = new Set([
  'ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload',
  'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption',
  'PutBucketCors', 'PutBucketLifecycleConfiguration',
]);
const R2_FREE = new Set(['DeleteObject', 'DeleteBucket', 'AbortMultipartUpload', 'DeleteObjects']);
/** A Durable Object is billed as 128 MB of memory while it is active. */
export const DO_GB_PER_OBJECT = 0.125;

/** Normalizes a GraphQL hour to the stored form ('2026-11-12T14:00:00Z'). */
export function hourOf(value: string): string {
  const d = new Date(value);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString().replace('.000Z', 'Z');
}

export interface NormalizeResult {
  rows: OpsRow[];
  /** Groups dropped because they are not ours (should be 0: the query is filtered). */
  dropped: number;
}

export function normalize(data: OpsResponse, index: ManifestIndex): NormalizeResult {
  const rows = new Map<string, OpsRow>();
  let dropped = 0;
  const row = (resource: Resource | undefined, hourValue: string): OpsRow | null => {
    if (!resource) {
      dropped++;
      return null;
    }
    const hour = hourOf(hourValue);
    const key = `${hour}|${resource.id}`;
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { hour, resource, values: {} }));
    return r;
  };
  const add = (r: OpsRow, m: Metric, v: number | undefined | null) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    r.values[m] = (r.values[m] ?? 0) + v;
  };
  const max = (r: OpsRow, m: Metric, v: number | undefined | null) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    r.values[m] = Math.max(r.values[m] ?? -Infinity, v);
  };

  // Workers: one group per status; sum the counts, request-weight the p50, keep the worst p99
  const cpuWeight = new Map<OpsRow, { w: number; sum: number }>();
  for (const g of data.workers ?? []) {
    const r = row(index.find('worker', g.dimensions.scriptName), g.dimensions.datetimeHour);
    if (!r) continue;
    add(r, 'requests', g.sum.requests);
    add(r, 'errors', g.sum.errors);
    if (typeof g.sum.cpuTimeUs === 'number') add(r, 'cpu_ms', g.sum.cpuTimeUs / 1000);
    add(r, 'log_events', g.sum.requests * (r.resource.logsRate ?? 1) * LOG_EVENTS_PER_REQUEST);
    if (r.resource.logpush) add(r, 'logpush_requests', g.sum.requests);
    max(r, 'cpu_p99', g.quantiles?.cpuTimeP99);
    if (g.sum.requests > 0 && typeof g.quantiles?.cpuTimeP50 === 'number') {
      const acc = cpuWeight.get(r) ?? { w: 0, sum: 0 };
      acc.w += g.sum.requests;
      acc.sum += g.sum.requests * g.quantiles.cpuTimeP50;
      cpuWeight.set(r, acc);
    }
  }
  for (const [r, acc] of cpuWeight) if (acc.w > 0) r.values.cpu_p50 = Math.round(acc.sum / acc.w);

  for (const g of data.d1 ?? []) {
    const r = row(index.find('d1', g.dimensions.databaseId), g.dimensions.datetimeHour);
    if (!r) continue;
    add(r, 'requests', g.sum.readQueries + g.sum.writeQueries);
    add(r, 'reads', g.sum.rowsRead);
    add(r, 'writes', g.sum.rowsWritten);
    max(r, 'latency_p50', g.quantiles?.queryBatchTimeMsP50);
    max(r, 'latency_p99', g.quantiles?.queryBatchTimeMsP99);
  }
  for (const g of data.d1Storage ?? []) {
    const r = row(index.find('d1', g.dimensions.databaseId), g.dimensions.datetimeHour);
    if (r) max(r, 'stored_bytes', g.max.databaseSizeBytes);
  }

  for (const g of data.r2 ?? []) {
    const r = row(index.find('r2', g.dimensions.bucketName), g.dimensions.datetimeHour);
    if (!r) continue;
    add(r, 'requests', g.sum.requests);
    add(r, 'bytes', g.sum.responseObjectSize);
    if (R2_CLASS_A.has(g.dimensions.actionType)) add(r, 'writes', g.sum.requests);
    else if (!R2_FREE.has(g.dimensions.actionType)) add(r, 'reads', g.sum.requests);
  }
  // The MP4 slice (manifest SLICES): its Class B reads move from the bucket's row to their own line
  for (const g of data.r2Mp4 ?? []) {
    const action = g.dimensions.actionType;
    if (R2_CLASS_A.has(action) || R2_FREE.has(action)) continue;
    const r = row(index.findSlice(g.dimensions.bucketName, MP4_OBJECTS), g.dimensions.datetimeHour);
    if (!r) continue;
    add(r, 'requests', g.sum.requests);
    add(r, 'reads', g.sum.requests);
    add(r, 'bytes', g.sum.responseObjectSize);
    const bucket = rows.get(`${r.hour}|r2:${g.dimensions.bucketName}`);
    if (!bucket) continue;
    for (const [m, v] of [['requests', g.sum.requests], ['reads', g.sum.requests], ['bytes', g.sum.responseObjectSize]] as const) {
      if (typeof v === 'number' && Number.isFinite(v) && typeof bucket.values[m] === 'number') bucket.values[m] = Math.max(0, bucket.values[m]! - v);
    }
  }
  for (const g of data.r2Storage ?? []) {
    const r = row(index.find('r2', g.dimensions.bucketName), g.dimensions.datetimeHour);
    if (!r) continue;
    max(r, 'stored_bytes', g.max.payloadSize);
    max(r, 'objects', g.max.objectCount);
  }

  // Queue backlog comes in 15-minute averages: the hour's mean and its worst quarter
  const backlog = new Map<OpsRow, number[]>();
  for (const g of data.queueBacklog ?? []) {
    const r = row(index.find('queue', g.dimensions.queueId), g.dimensions.datetimeFifteenMinutes);
    if (!r || typeof g.avg?.messages !== 'number') continue;
    const list = backlog.get(r) ?? [];
    list.push(g.avg.messages);
    backlog.set(r, list);
  }
  for (const [r, list] of backlog) {
    r.values.backlog_avg = Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 100) / 100;
    r.values.backlog_max = Math.max(...list);
  }
  for (const g of data.queueOps ?? []) {
    const r = row(index.find('queue', g.dimensions.queueId), g.dimensions.datetimeHour);
    if (!r) continue;
    if (g.dimensions.actionType === 'WriteMessage') {
      add(r, 'writes', g.count);
      add(r, 'requests', g.count);
    } else if (g.dimensions.actionType === 'ReadMessage') add(r, 'reads', g.count);
  }

  // KV: reads are billed apart from writes, deletes and lists (all three at the write price)
  for (const g of data.kv ?? []) {
    const r = row(index.find('kv', g.dimensions.namespaceId), g.dimensions.datetimeHour);
    if (!r) continue;
    add(r, 'requests', g.sum.requests);
    const action = g.dimensions.actionType;
    add(r, /read/i.test(action) ? 'reads' : 'writes', g.sum.requests);
    if (/list/i.test(action)) add(r, 'kv_lists', g.sum.requests);
    else if (/delete/i.test(action)) add(r, 'kv_deletes', g.sum.requests);
  }
  for (const g of data.kvStorage ?? []) {
    const r = row(index.find('kv', g.dimensions.namespaceId), g.dimensions.datetimeHour);
    if (!r) continue;
    max(r, 'stored_bytes', g.max.byteCount);
    max(r, 'objects', g.max.keyCount);
  }

  // Durable Objects: duration is billed per active object at 128 MB (activeTime is in µs)
  for (const g of data.doPeriodic ?? []) {
    const r = row(index.find('do', g.dimensions.namespaceId), g.dimensions.datetimeHour);
    if (!r) continue;
    add(r, 'gb_seconds', (g.sum.activeTime / 1e6) * DO_GB_PER_OBJECT);
    add(r, 'reads', g.sum.storageReadUnits);
    add(r, 'writes', g.sum.storageWriteUnits);
    add(r, 'deletes', g.sum.storageDeletes);
    add(r, 'rows_read', g.sum.rowsRead);
    add(r, 'rows_written', g.sum.rowsWritten);
  }
  for (const g of data.doStorage ?? []) {
    // A group may list several namespaces: its size goes to the first of ours (sizes are maxima, not sums)
    const ns = (g.dimensions.namespaceIds ?? []).find((id) => index.find('do', id));
    const r = row(ns ? index.find('do', ns) : undefined, g.dimensions.datetimeHour);
    if (r) max(r, 'stored_bytes', g.max.storedBytes);
  }
  for (const g of data.doSqlStorage ?? []) {
    const r = row(index.find('do', g.dimensions.namespaceId), g.dimensions.datetimeHour);
    if (r) max(r, 'sql_stored_bytes', g.max.storedBytes);
  }
  for (const g of data.images ?? []) {
    const r = row(index.find('worker', g.dimensions.scriptName), g.dimensions.datetimeHour);
    if (r) add(r, 'image_transforms', g.sum.billableEventCount);
  }
  for (const g of data.doRequests ?? []) {
    const r = row(index.find('do', g.dimensions.namespaceId), g.dimensions.datetimeHour);
    if (r) add(r, 'requests', g.sum.requests);
  }

  return { rows: [...rows.values()], dropped };
}
