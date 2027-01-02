/** The ads routes on real SQL (search and reports databases), with api-videos answered by hand. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type { AdLinkCheck } from '@al-ummah/shared-types';
import adsRouter from '../src/routers/ads.router';
import contentRouter from '../src/routers/content.router';
import { sqliteD1 } from './d1-sqlite';

const MIGRATIONS = join(process.cwd(), '..', 'api-videos', 'migrations', 'search');

/** The search D1: a batch is one transaction, as D1's is. */
export function searchD1() {
  const raw = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
  const exec = (sql: string, args: unknown[]) => {
    if (args.length > 100) throw new Error('D1_ERROR: too many SQL variables');
    const stmt = raw.prepare(sql);
    const params = args as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: stmt.all(...params).map((r) => ({ ...r })), success: true, meta: { changes: 0 } };
    return { results: [], success: true, meta: { changes: Number(stmt.run(...params).changes) } };
  };
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    first: async () => (exec(sql, args).results as unknown[])[0] ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
    _run: () => exec(sql, args),
  });
  const batch = async (list: { _run(): unknown }[]) => {
    raw.exec('BEGIN');
    try {
      const out = list.map((s) => s._run());
      raw.exec('COMMIT');
      return out;
    } catch (e) {
      raw.exec('ROLLBACK');
      throw e;
    }
  };
  return { prepare: (sql: string) => statement(sql), batch, raw };
}

export interface Reply {
  status: number;
  body: Record<string, any>;
  result: any;
}

export const IMAGE = `/ads/${'a1'.repeat(16)}.jpg`;
export const VIDEO = `/ads/${'b2'.repeat(16)}.mp4`;
export const ID = `adc_${'0a'.repeat(16)}`;
/** Runs all of 2099, so a test never meets its end. */
export const adInput = (change: Record<string, unknown> = {}) => ({ id: ID, link: 'https://dalw.example/wells', surfaces: ['home', 'watch'], firstDay: '2099-01-01', lastDay: '2099-12-31', priority: 'normal', ...change });
/** What the form sends. `media` null: none chosen */
export function adForm(change: Record<string, unknown> = {}, media: null | 'image' | 'video' = 'image'): FormData {
  const form = new FormData();
  form.set('ad', JSON.stringify(adInput(change)));
  if (media) form.set('image', new File(['i'], 'i.jpg', { type: 'image/jpeg' }));
  if (media === 'video') form.set('video', new File(['v'], 'v.mp4', { type: 'video/mp4' }));
  return form;
}

const at = '2027-01-01T00:00:00.000Z';

export async function setup() {
  const search = searchD1();
  const reports = sqliteD1();
  for (const [u, role] of [['amal', 'admin'], ['bilal', 'admin'], ['dina', 'admin'], ['sara', 'super_admin'], ['mona', 'moderator']] as const) {
    await reports.prepare('INSERT INTO admin_staff (user_id, role, name, email, active, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, NULL, 1, ?, ?, ?)').bind(u, role, u, at, at, at).run();
  }
  const videos = {
    link: { ok: true, name: 'dalw.example' } as AdLinkCheck,
    refuseMedia: null as null | { status: number; code: string },
    asked: [] as string[],
    /** Runs while a link is being followed: what someone else does in those seconds */
    meanwhile: null as null | (() => unknown),
  };
  const env = {
    SEARCH_DB: search,
    REPORTS_DB: reports,
    INTERNAL_API_KEY: 'k',
    ENVIRONMENT: 'qa',
    VIDEOS: {
      async fetch(input: string, init?: { body?: unknown }) {
        const path = new URL(input).pathname;
        videos.asked.push(path);
        if (path === '/internal/admin/ads/link-check') {
          const act = videos.meanwhile;
          videos.meanwhile = null;
          await act?.();
          return Response.json({ success: true, result: videos.link });
        }
        if (path === '/internal/admin/ads/media') {
          if (videos.refuseMedia) return Response.json({ success: false, code: videos.refuseMedia.code }, { status: videos.refuseMedia.status });
          return Response.json({ success: true, result: { imageKey: IMAGE, videoKey: (init!.body as FormData).get('video') ? VIDEO : null } });
        }
        return Response.json({ success: false, code: 'not_found' }, { status: 404 });
      },
    },
  };
  /** A person's requests. */
  const as = (userId: string, roles: string[] = ['admin']) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId, roles, payload: {} } as never);
      await next();
    });
    app.route('/api/ads', adsRouter as never);
    app.route('/api/content', contentRouter as never);
    return async (method: string, path: string, json?: unknown): Promise<Reply> => {
      const form = json instanceof FormData;
      const res = await app.request(`/api${path}`, { method, body: json === undefined ? undefined : form ? json : JSON.stringify(json), headers: form || json === undefined ? {} : { 'Content-Type': 'application/json' } }, env as never);
      const body = (await res.json()) as Record<string, any>;
      return { status: res.status, body, result: body.result };
    };
  };
  const audit = async () =>
    ((await reports.prepare("SELECT key, old_value, new_value, actor_id FROM site_settings_log WHERE key LIKE 'content:ad-%' ORDER BY created_at, rowid").all<any>()).results ?? []).map((r: any) => ({
      key: r.key as string,
      actor: r.actor_id as string,
      ...(JSON.parse(r.new_value) as { action: string; details?: Record<string, unknown> }),
      previous: r.old_value ? (JSON.parse(r.old_value) as Record<string, unknown>) : null,
    }));
  return { as, audit, env, reports, search, videos };
}

/** An ad that amal saved. */
export async function withAd(change: Record<string, unknown> = {}) {
  const t = await setup();
  const amal = t.as('amal');
  const made = await amal('POST', '/ads', adForm(change));
  if (made.status !== 201) throw new Error(JSON.stringify(made.body));
  return { ...t, amal, ad: made.result.ad };
}
