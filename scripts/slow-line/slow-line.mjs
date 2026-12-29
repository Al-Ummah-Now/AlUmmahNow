#!/usr/bin/env node
/**
 * A slow, broken internet line for tests (README.md beside this file). No dependencies.
 *
 * One port, two ways in:
 *   - forward proxy: CONNECT host:443 and absolute-form http:// requests (TLS stays end to end);
 *   - plain relay to --target, for a client that only knows a base URL.
 * It shapes its own connections only, never the computer's network. All connections share one line.
 */
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

/** Speeds in bits per second, times in ms. `cut`: every open connection breaks after a time in this range. */
export const LINES = {
	'very-slow': { up: 64_000, down: 256_000, delay: 800 },
	'slow-broken': { up: 128_000, down: 512_000, delay: 600, cut: [20_000, 90_000] },
	'comes-and-goes': { up: 1_000_000, down: 4_000_000, delay: 200, on: 60_000, off: 120_000 },
	good: { up: 50_000_000, down: 50_000_000, delay: 40 },
};

/** The same line `n` times faster: sizes and times of a test shrink together, bytes per cut stay. */
export function scaleLine(line, n) {
	const t = (ms) => (ms === undefined ? undefined : ms / n);
	return { ...line, up: line.up * n, down: line.down * n, delay: t(line.delay), cut: line.cut?.map(t), on: t(line.on), off: t(line.off) };
}

/** Same seed, same cuts. */
function randomFrom(seed) {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** One direction of the line, shared by every connection: slices are sent one after another at `bps`. */
class Lane {
	constructor(bps) {
		this.bps = bps;
		this.freeAt = 0;
	}
	/** ms until `bytes` have been sent */
	take(bytes) {
		const now = performance.now();
		this.freeAt = Math.max(now, this.freeAt) + (bytes * 8000) / this.bps;
		return this.freeAt - now;
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} o
 * @param {object} o.line one of LINES or your own numbers
 * @param {string} [o.target] host:port for clients that do not use a forward proxy
 * @param {'reset' | 'silent'} [o.cutMode] reset: both sides see a broken connection. silent: nothing moves any more and nobody is told
 */
export async function startSlowLine({ line, target, port = 0, host = '127.0.0.1', seed = 1, cutMode = 'reset', log = () => {} }) {
	const random = randomFrom(seed);
	const lanes = { up: new Lane(line.up), down: new Lane(line.down) };
	const links = new Set();
	const silenced = new Set();
	const stats = { up: 0, down: 0, connections: 0, refused: 0, cuts: 0, online: true, startedAt: Date.now() };
	let timer;

	async function pump(from, to, dir, link) {
		// About 50 ms of the line at a time, so that a cut falls inside a request and connections share fairly
		const slice = Math.min(65_536, Math.max(256, Math.floor(line[dir] / 8 / 20)));
		let lastWrite = Promise.resolve();
		// Leaving the loop must not close the socket: a silent cut tells nobody
		for await (const chunk of from.iterator({ destroyOnReturn: false })) {
			for (let at = 0; at < chunk.length; at += slice) {
				const piece = chunk.subarray(at, at + slice);
				await sleep(lanes[dir].take(piece.length));
				if (link.dead) return;
				// The delay is a property of the way, not of the sender: it does not lower the speed
				const arrives = sleep(line.delay / 2);
				lastWrite = lastWrite.then(() => arrives).then(async () => {
					if (link.dead || to.destroyed) return;
					stats[dir] += piece.length;
					link[dir] += piece.length;
					if (!to.write(piece)) {
						await new Promise((resolve) => {
							const go = () => {
								to.off('drain', go).off('close', go);
								resolve();
							};
							to.on('drain', go).on('close', go);
						});
					}
				});
				if (to.writableNeedDrain) await lastWrite;
			}
		}
		await lastWrite;
		if (!link.dead) await new Promise((resolve) => { to.once('close', resolve); to.end(resolve); });
	}

	function breakLink(link) {
		if (link.dead) return;
		link.dead = true;
		clearTimeout(link.timer);
		links.delete(link);
		stats.cuts++;
		log(`cut #${link.id} after ${((Date.now() - link.at) / 1000).toFixed(1)} s, up ${link.up}, down ${link.down}`);
		if (cutMode === 'reset') for (const s of [link.client, link.server]) s.resetAndDestroy();
		else {
			link.silent = true;
			silenced.add(link);
		}
	}

	function join(client, server, head) {
		const link = { id: ++stats.connections, client, server, at: Date.now(), up: 0, down: 0, dead: false };
		links.add(link);
		const drop = () => {
			clearTimeout(link.timer);
			links.delete(link);
			// A silent cut tells the other side nothing until close()
			if (link.silent) return;
			link.dead = true;
			client.destroy();
			server.destroy();
		};
		// An orderly end travels through the pumps, behind the bytes still on their way; only a broken socket ends both at once
		const onClose = (broken) => { if (broken) drop(); };
		for (const s of [client, server]) {
			s.setNoDelay(true);
			s.on('error', () => {});
			s.on('close', onClose);
		}
		if (line.cut) link.timer = setTimeout(() => breakLink(link), line.cut[0] + random() * (line.cut[1] - line.cut[0]));
		if (head?.length) client.unshift(head);
		Promise.all([pump(client, server, 'up', link), pump(server, client, 'down', link)]).then(() => { if (!link.dead) drop(); }, drop);
	}

	function dial(address, client, onConnect) {
		const { hostname, port: p } = new URL(`tcp://${address}`);
		const server = net.connect({ host: hostname.replace(/^\[|\]$/g, ''), port: Number(p) || 443, allowHalfOpen: true });
		const fail = () => client.destroy();
		server.once('error', fail);
		client.once('error', () => server.destroy());
		server.once('connect', () => {
			server.off('error', fail);
			onConnect(server);
		});
	}

	const open = new Set();
	const listener = net.createServer({ allowHalfOpen: true }, (client) => {
		open.add(client);
		client.on('close', () => open.delete(client));
		client.on('error', () => {});
		if (!stats.online) {
			stats.refused++;
			client.resetAndDestroy();
			return;
		}
		let head = Buffer.alloc(0);
		const onData = (data) => {
			head = Buffer.concat([head, data]);
			const end = head.indexOf('\r\n');
			if (end < 0 && head.length < 16_384) return;
			const first = head.subarray(0, Math.max(0, end)).toString('latin1');
			const connect = /^CONNECT (\S+) HTTP/.exec(first);
			const absolute = /^[A-Z]+ http:\/\/([^/\s]+)(\S*) HTTP/.exec(first);
			if (connect) {
				const headersEnd = head.indexOf('\r\n\r\n');
				if (headersEnd < 0) return;
				client.off('data', onData).pause();
				dial(connect[1], client, (server) => {
					client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
					join(client, server, head.subarray(headersEnd + 4));
				});
				return;
			}
			client.off('data', onData).pause();
			if (absolute) {
				// Later requests on the same connection stay absolute: every server must accept that form (RFC 9112 §3.2.2)
				const to = absolute[1].includes(':') ? absolute[1] : `${absolute[1]}:80`;
				dial(to, client, (server) => join(client, server, head));
			} else if (target) {
				dial(target, client, (server) => join(client, server, head));
			} else client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
		};
		client.on('data', onData);
	});

	function setOnline(on) {
		if (stats.online === on) return;
		stats.online = on;
		log(on ? 'online' : 'offline');
		if (!on) for (const link of [...links]) breakLink(link);
	}
	function schedule() {
		if (!line.on || !line.off) return;
		timer = setTimeout(() => {
			setOnline(!stats.online);
			schedule();
		}, stats.online ? line.on : line.off);
	}

	await new Promise((resolve, reject) => listener.once('error', reject).listen(port, host, resolve));
	schedule();
	return {
		port: listener.address().port,
		url: `http://${host}:${listener.address().port}`,
		stats: () => ({ ...stats, open: links.size, seconds: (Date.now() - stats.startedAt) / 1000 }),
		/** Break every open connection now. */
		cut: () => { for (const link of [...links]) breakLink(link); },
		/** false: break everything and refuse new connections until true. Stops the line's own on/off times. */
		setOnline: (on) => { clearTimeout(timer); setOnline(on); },
		close: async () => {
			clearTimeout(timer);
			for (const link of links) clearTimeout(link.timer);
			for (const link of [...links, ...silenced]) {
				link.dead = true;
				link.server.destroy();
			}
			for (const s of open) s.destroy();
			await new Promise((resolve) => listener.close(resolve));
		},
	};
}

/** GET /stats, POST /cut, /offline, /online, /quit: for tests that are not JavaScript. */
export async function startControl(slow, port = 0, onQuit = () => {}) {
	const server = http.createServer((req, res) => {
		const path = new URL(req.url, 'http://x').pathname;
		if (req.method === 'POST' && path === '/cut') slow.cut();
		else if (req.method === 'POST' && path === '/offline') slow.setOnline(false);
		else if (req.method === 'POST' && path === '/online') slow.setOnline(true);
		else if (req.method === 'POST' && path === '/quit') setImmediate(onQuit);
		else if (!(req.method === 'GET' && path === '/stats')) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json' }).end(`${JSON.stringify(slow.stats())}\n`);
	});
	await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
	return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function main() {
	const args = {};
	for (let i = 2; i < process.argv.length; i++) {
		const [name, inline] = process.argv[i].replace(/^--/, '').split('=');
		args[name] = inline ?? (process.argv[i + 1]?.startsWith('--') || process.argv[i + 1] === undefined ? 'true' : process.argv[++i]);
	}
	const named = LINES[args.line ?? 'slow-broken'];
	if (args.help || !named) {
		console.error(`usage: slow-line.mjs --line ${Object.keys(LINES).join('|')} [--target host:port] [--port n] [--control n] [--host ip]\n  [--scale n] [--up bit/s] [--down bit/s] [--delay ms] [--cut from-to (s)] [--on s --off s] [--seed n] [--cut-mode reset|silent] [--edge]`);
		process.exit(args.help ? 0 : 64);
	}
	const line = { ...named };
	for (const k of ['up', 'down', 'delay']) if (args[k]) line[k] = Number(args[k]);
	if (args.cut) line.cut = args.cut.split('-').map((s) => Number(s) * 1000);
	for (const k of ['on', 'off']) if (args[k]) line[k] = Number(args[k]) * 1000;
	const scale = Number(args.scale ?? 1);
	const edge = args.edge ? await (await import('./edge.mjs')).startEdge({ target: args.target, idleMs: 15_000 / scale }) : null;
	const slow = await startSlowLine({
		line: scaleLine(line, scale),
		target: edge?.host ?? args.target,
		port: Number(args.port ?? 0),
		host: args.host,
		seed: Number(args.seed ?? 1),
		cutMode: args['cut-mode'],
		log: (m) => console.error(`[slow-line] ${m}`),
	});
	const quit = async () => {
		console.error(`[slow-line] ${JSON.stringify(slow.stats())}`);
		await slow.close();
		await edge?.close();
		process.exit(0);
	};
	const control = await startControl(slow, Number(args.control ?? 0), quit);
	// One line on stdout, so that a script can read the ports
	console.log(JSON.stringify({ port: slow.port, url: slow.url, control: `http://127.0.0.1:${control.port}` }));
	process.on('SIGINT', quit).on('SIGTERM', quit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
