/**
 * Cloudflare's edge in front of a local server: it hands a request over only when the last byte of its body is there
 * (measured on QA on 2026-12-28 over HTTP/1.1, 2 and 3, from 100 KB to 40 MB; docs/media-delivery/SLOW-UPLOADS.md).
 * A request that breaks, or brings nothing for `idleMs`, never reaches the server. Without this in front, a local
 * server sees the pieces a broken line lost in reality.
 */
import http from 'node:http';

export async function startEdge({ target, port = 0, host = '127.0.0.1', idleMs = 15_000 }) {
	const stats = { passed: 0, lost: 0 };
	const at = () => new URL(`http://${typeof target === 'function' ? target() : target}`);
	const server = http.createServer(async (req, res) => {
		const body = [];
		let timer;
		const alive = () => {
			clearTimeout(timer);
			timer = setTimeout(() => req.destroy(), idleMs);
		};
		alive();
		try {
			for await (const chunk of req) {
				body.push(chunk);
				alive();
			}
		} catch {
			stats.lost++;
			return;
		} finally {
			clearTimeout(timer);
		}
		stats.passed++;
		const { hostname, port: to } = at();
		const { 'transfer-encoding': chunked, ...headers } = req.headers;
		if (chunked) headers['content-length'] = String(body.reduce((sum, b) => sum + b.length, 0));
		const onward = http.request({ hostname, port: to, method: req.method, path: req.url.replace(/^http:\/\/[^/]+/, ''), headers, agent: false }, (answer) => {
			res.writeHead(answer.statusCode, answer.headers);
			answer.on('error', () => res.destroy()).pipe(res);
		});
		// A server may answer before it has read the body and close: its answer counts
		onward.on('socket', (socket) => socket.on('error', () => undefined));
		onward.on('error', () => res.destroy()).end(Buffer.concat(body));
	});
	server.requestTimeout = 0;
	await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
	return {
		host: `${host}:${server.address().port}`,
		stats: () => ({ ...stats }),
		close: () => {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}
