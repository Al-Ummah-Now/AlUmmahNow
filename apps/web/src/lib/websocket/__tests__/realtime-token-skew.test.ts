/** @jest-environment node */
import fs from 'node:fs';
import path from 'node:path';

const src = (file: string) => fs.readFileSync(path.join(process.cwd(), 'src', file), 'utf8');

/**
 * An open page reconnects for hours, across releases. A server action of a release that is gone answers
 * without flight data (prod 2026-11-25: "can't access property map, e is undefined").
 */
describe('the realtime token on (re)connect', () => {
  it('WebSocketProvider reads it from the route handler, not a server action', () => {
    const provider = src('lib/websocket/WebSocketProvider.tsx');
    expect(provider).toContain("import { fetchRealtimeToken } from '@/lib/auth/client-token'");
    expect(provider).not.toContain('@/lib/actions');
  });

  it('useVideoWebSocket shares the provider socket instead of opening its own (#379)', () => {
    const hook = src('hooks/useVideoWebSocket.ts');
    expect(hook).not.toContain('new WebSocketManager');
    expect(hook).not.toContain('@/lib/actions');
  });
});
