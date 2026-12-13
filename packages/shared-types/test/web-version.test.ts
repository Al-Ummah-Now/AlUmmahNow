import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { staleDeploymentResponse } from '../src/web-version.ts';

describe('stale deployment requests', () => {
  it('responds to a stale RSC navigation without sending Flight data', () => {
    const response = staleDeploymentResponse(new Request('https://local.test/page?_rsc=next', {
      headers: { 'x-deployment-id': 'build-a' },
    }), 'build-b');
    assert.equal(response?.status, 409);
    assert.equal(response.headers.get('x-nextjs-deployment-id'), 'build-b');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.body, null);
  });

  it('rejects a stale Server Action with the header the client uses to reload', () => {
    const response = staleDeploymentResponse(new Request('https://local.test/page', {
      method: 'POST',
      headers: { 'next-action': 'still-valid-action-id', 'x-deployment-id': 'build-a' },
    }), 'build-b');
    assert.equal(response?.status, 404);
    assert.equal(response.headers.get('x-nextjs-action-not-found'), '1');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });

  it('passes through matching builds, ordinary requests, and requests without a deployment ID', () => {
    for (const [headers, deploymentId] of [
      [{ RSC: '1', 'x-deployment-id': 'build-b' }, 'build-b'],
      [{ RSC: '1' }, 'build-b'],
      [{ RSC: '1', 'x-deployment-id': 'build-a' }, undefined],
    ] as const) {
      const request = new Request('https://local.test/page', { headers: new Headers(Object.entries(headers)) });
      assert.equal(staleDeploymentResponse(request, deploymentId), null);
    }
  });
});
