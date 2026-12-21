import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindingProblem, bindingsOf, checkRepo, entryProblem, objectProblem, sourceProblems } from '../check-tenancy.ts';

const problemsOf = (config: Record<string, unknown>) => bindingsOf(config, 'w').map(bindingProblem).filter(Boolean);

describe('check-tenancy', () => {
  it('passes on the repo', () => {
    assert.deepEqual(checkRepo(resolve(dirname(fileURLToPath(import.meta.url)), '../../..')), []);
  });

  it('wants every binding classified, in named environments too, and with its kind', () => {
    assert.deepEqual(problemsOf({ d1_databases: [{ binding: 'SEARCH_DB' }], queues: { consumers: [{ queue: 'q' }], producers: [{ binding: 'JOBS_QUEUE' }] }, vars: { ENVIRONMENT: 'qa' } }), []);
    assert.match(problemsOf({ env: { stage: { vars: { NEW_URL: '' } } } })[0]!, /^w \[stage\]: NEW_URL is not classified/);
    assert.match(problemsOf({ r2_buckets: [{ binding: 'SEARCH_DB' }] })[0]!, /SEARCH_DB is a r2 binding, but classified as d1/);
    assert.match(problemsOf({ durable_objects: { bindings: [{ name: 'NEW_OBJECT', class_name: 'X' }] } })[0]!, /NEW_OBJECT is not classified/);
    assert.match(problemsOf({ vectorize: [{ binding: 'VECTORS' }] })[0]!, /VECTORS is a kind of binding/);
  });

  it('wants handlers exported through withTenancy', () => {
    assert.equal(entryProblem('a', 'export default withTenancy(withLogging({}));'), null);
    assert.ok(entryProblem('a', 'export default withLogging({});'));
  });

  it('wants a Durable Object that reads its env to take its tenant\'s', () => {
    const object = (body: string) => `export class A extends DurableObject {\n${body}\n}\nexport class B { x = tenantObjectEnv(ctx, env) }`;
    assert.ok(objectProblem('f', 'A', object('run() { return this.env.DB }')));
    assert.ok(objectProblem('f', 'A', object('constructor(state: S, env: Env) {}')));
    assert.equal(objectProblem('f', 'A', object('constructor(ctx: S, env: Env) { super(ctx, tenantObjectEnv(ctx, env)); }')), null);
    assert.equal(objectProblem('f', 'A', object('run() { return this.ctx.storage }')), null);
    assert.ok(objectProblem('f', 'C', object('')));
  });

  it('keeps the plain env out of every other file', () => {
    assert.equal(sourceProblems('f', "import { DurableObject } from 'cloudflare:workers';").length, 0);
    assert.equal(sourceProblems('f', "import { DurableObject, env } from 'cloudflare:workers';").length, 1);
    assert.equal(sourceProblems('f', "const mine = tenantEnv(env, 'default');").length, 1);
    assert.equal(sourceProblems('f', "platformStore(env, 'REPORTS_DB')").length, 1);
    assert.equal(sourceProblems('f', "otherTenantEnv(c.env, 'testbrand')").length, 1);
    assert.equal(sourceProblems('apps/admin-api/src/routers/tenants.router.ts', "otherTenantEnv(c.env, 'testbrand')").length, 0);
    assert.equal(sourceProblems('f', 'const id = tenantIdOf(env);').length, 0);
  });
});
