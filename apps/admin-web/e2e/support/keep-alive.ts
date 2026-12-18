/**
 * Short-lived idle connections for the suite's own `fetch` calls (the admin API, the issuer, the
 * stack's control API) and for Playwright's API requests (`page.request`, the `request` fixture).
 *
 * Node's fetch (undici) keeps an idle connection for 4 s; workerd closes one after 5 s. A
 * test process that was starved for a few seconds (the WebKit job runs four browsers beside the
 * stack on four cores) sends its next request on a connection the server has already closed, and
 * the call fails with `fetch failed: SocketError: other side closed` although the server is fine
 * (#1941: OPS-02 at support/api.ts). With a 1 s keep-alive the connection is closed here before
 * the server's limit can come into play unless the process stands still for several seconds.
 *
 * undici's global dispatcher is replaced by a new one of the same class with the shorter limit
 * (the class is read from the current dispatcher: this suite has no direct undici dependency).
 *
 * Playwright's API requests do not go through undici: each APIRequestContext keeps its own
 * `http.Agent({ keepAlive: true })` (in this process) with no idle limit, and workerd, which serves
 * every stack port, closes an idle connection after exactly 5 s. A test polling every 5 s therefore
 * sent its next request just as workerd closed the socket it reused: `apiRequestContext.get:
 * socket hang up (ECONNRESET)` (34-video-duplicates, both attempts of run 49681168882). Node's
 * agents get the same 1 s idle limit: a pooled socket is closed here after 1 s idle, and the limit
 * is lifted while a socket carries a request, so a slow answer is never cut.
 */
import http from 'node:http';
import type { Socket } from 'node:net';

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');
const KEEP_ALIVE_MS = 1000;

interface Dispatcher {
  constructor: new (options: { keepAliveTimeout: number; keepAliveMaxTimeout: number }) => Dispatcher;
  shortKeepAlive?: true;
}

export function shortKeepAlive(): boolean {
  // Node loads undici lazily; reading a global it provides loads it and installs the dispatcher
  void globalThis.Headers;
  const holder = globalThis as unknown as Record<symbol, Dispatcher | undefined>;
  const current = holder[GLOBAL_DISPATCHER];
  if (!current) return false;
  if (current.shortKeepAlive) return true;
  const next = new current.constructor({ keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS });
  next.shortKeepAlive = true;
  holder[GLOBAL_DISPATCHER] = next;
  return true;
}

/** Node's http(s) agents (https.Agent extends http.Agent) close an idle pooled socket after 1 s. */
export function shortAgentKeepAlive(): void {
  const proto = http.Agent.prototype as typeof http.Agent.prototype & { shortKeepAlive?: true };
  if (proto.shortKeepAlive) return;
  const keepSocketAlive = proto.keepSocketAlive;
  const reuseSocket = proto.reuseSocket;
  // Node destroys a free socket when it times out (the agent's own 'timeout' listener)
  proto.keepSocketAlive = function (this: http.Agent, socket: Socket) {
    // Node returns whether the socket stays pooled (typed as void in @types/node)
    const keep = keepSocketAlive.call(this, socket) as unknown as boolean;
    if (keep) socket.setTimeout(KEEP_ALIVE_MS);
    return keep;
  };
  proto.reuseSocket = function (this: http.Agent, socket: Socket, request: http.ClientRequest) {
    socket.setTimeout(0);
    return reuseSocket.call(this, socket, request);
  };
  proto.shortKeepAlive = true;
}

shortKeepAlive();
shortAgentKeepAlive();
