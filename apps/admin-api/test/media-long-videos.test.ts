/** Long videos on several machines (Video providers → Cloudflare R2 settings): who may change it, and its audit rows. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LONG_VIDEOS_AUDIT_KEY } from '@al-ummah/shared-types';
import mediaRouter from '../src/routers/media.router';
import { sqliteD1 } from './d1-sqlite';

function setup(roles: string[], putStatus = 200) {
  const puts: unknown[] = [];
  let stored = { enabled: true, maxMachines: 8, isDefault: true };
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        assert.equal(new URL(input).pathname, '/internal/media/long-videos');
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { enabled: boolean; maxMachines: number };
          puts.push(body);
          if (putStatus !== 200) return Response.json({ success: false, error: 'refused' }, { status: putStatus });
          stored = { enabled: body.enabled, maxMachines: body.maxMachines, isDefault: false };
        }
        return Response.json({ success: true, result: stored });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/media', mediaRouter);
  const send = (json?: unknown) => app.request('/api/media/long-videos', json === undefined ? undefined : { method: 'PUT', body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } }, env as never);
  const audit = async () => (await env.REPORTS_DB.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log').all<Record<string, string>>()).results ?? [];
  return { send, puts, audit };
}

describe('long videos on several machines', () => {
  it('every admin role reads it; a moderator cannot change it', async () => {
    const { send, puts, audit } = setup(['Moderator']);
    assert.equal((await send()).status, 200);
    assert.equal((await send({ enabled: false, maxMachines: 8 })).status, 403);
    assert.deepEqual([puts.length, (await audit()).length], [0, 0]);
  });

  it('a change is audited with what it was, and so is its Undo', async () => {
    const { send, puts, audit } = setup(['Admin']);
    assert.equal((await send({ enabled: false, maxMachines: 4 })).status, 200);
    assert.deepEqual(puts, [{ enabled: false, maxMachines: 4, actorId: 'admin-1' }]);
    const [row] = await audit();
    assert.deepEqual([row!.key, row!.actor_id, JSON.parse(row!.old_value!), JSON.parse(row!.new_value!)], [LONG_VIDEOS_AUDIT_KEY, 'admin-1', { enabled: true, maxMachines: 8, isDefault: true }, { enabled: false, maxMachines: 4 }]);
    await send({ enabled: true, maxMachines: 8, undo: true });
    assert.ok((await audit()).some((r) => JSON.parse(r.new_value!).undo === true));
  });

  it('what is no setting is refused here, and a change that failed leaves no audit row', async () => {
    const { send, puts } = setup(['Admin']);
    for (const bad of [{}, { enabled: 1, maxMachines: 8 }, { enabled: true, maxMachines: 1 }, { enabled: true, maxMachines: 33 }, { enabled: true, maxMachines: 8, undo: 'yes' }]) assert.equal((await send(bad)).status, 400, JSON.stringify(bad));
    assert.equal(puts.length, 0);
    const refused = setup(['Admin'], 400);
    assert.equal((await refused.send({ enabled: true, maxMachines: 8 })).status, 400);
    assert.equal((await refused.audit()).length, 0);
  });
});
