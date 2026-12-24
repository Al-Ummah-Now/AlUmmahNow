/**
 * What one stream costs: the relay's container held to one processor, real RTMPS in, HTTPS out, N streams at 6 Mbit/s.
 * Linux with Docker and ffmpeg (.github/workflows/rtmp-relay.yml runs it).
 *
 *   node load.mjs <image> <settings file: ../deploy/relay.env.example (1 GB) or ../deploy/relay.env.4gb.example>
 */
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [image, settingsFile] = process.argv.slice(2);
const settings = Object.fromEntries(readFileSync(settingsFile, 'utf8').split('\n').filter((l) => /^[A-Z]/.test(l)).map((l) => l.split(/=(.*)/).slice(0, 2)));
const memory = settings.RELAY_MEMORY;
const megabytes = parseInt(memory) * (memory.endsWith('g') ? 1024 : 1);
const LIMIT = Number(settings.RELAY_MAX_STREAMS);
// How long an outage the waiting room holds at the limit, at 0.77 MB a second; Queue ends it at 30 s in any case
const COVERED = Math.min(26, Math.floor((Number(settings.RELAY_MAX_BUFFERED_MB) / (LIMIT * 0.77)) * 0.95));
const KBPS = 6000;
const SECONDS = 40;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const dir = mkdtempSync(join(tmpdir(), 'load-'));
chmodSync(dir, 0o755);
const file = (n) => join(dir, n);

sh('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=edge.test', '-addext', 'subjectAltName=DNS:edge.test,DNS:localhost', '-keyout', file('key.pem'), '-out', file('cert.pem'));
chmodSync(file('key.pem'), 0o644);
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30,noise=alls=20:allf=t', '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-pix_fmt', 'yuv420p', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-b:v', `${KBPS - 160}k`, '-maxrate', `${KBPS - 160}k`, '-bufsize', `${KBPS}k`, '-c:a', 'aac', '-b:a', '160k', file('in.flv')]);

/** The edge: takes everything, or nothing while down. */
let down = false;
let segments = 0;
const edge = createServer({ key: readFileSync(file('key.pem')), cert: readFileSync(file('cert.pem')) }, (req, res) => {
	req.resume().on('end', () => {
		if (!down && /\/seg_\d+\.m4s$/.test(req.url)) segments++;
		res.writeHead(down ? 503 : req.method === 'PUT' ? 201 : 204).end();
	});
});
await new Promise((r) => edge.listen(9443, r));

sh('docker', 'run', '-d', '--name', 'relay-load', '--cpuset-cpus', '0', '--memory', memory, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--add-host', 'edge.test:host-gateway', '-p', '127.0.0.1:8443:8443', '-v', `${dir}:/t:ro`,
	...Object.entries({
		RELAY_EDGES: 'live=https://edge.test:9443', RELAY_TLS_ADDR: ':8443', RELAY_CERT_FILE: '/t/cert.pem', RELAY_KEY_FILE: '/t/key.pem', SSL_CERT_FILE: '/t/cert.pem', RELAY_STATUS_ADDR: '127.0.0.1:9000',
		RELAY_MAX_STREAMS: '200', RELAY_MAX_CONNS: '400', RELAY_MAX_PER_IP: '400', RELAY_MAX_BUFFERED_MB: settings.RELAY_MAX_BUFFERED_MB, GOMEMLIMIT: settings.GOMEMLIMIT,
	}).flatMap(([k, v]) => ['-e', `${k}=${v}`]), image);
await sleep(5000);
const [id, pid] = sh('docker', 'inspect', '-f', '{{.Id}} {{.State.Pid}}', 'relay-load').split(' ');
const group = `/sys/fs/cgroup/system.slice/docker-${id}.scope`;
const status = () => JSON.parse(sh('docker', 'exec', 'relay-load', '/rtmp-relay', 'status'));
const read = () => {
	const net = readFileSync(`/proc/${pid}/net/dev`, 'utf8').split('\n').filter((l) => /^\s*eth/.test(l)).map((l) => l.split(':')[1].trim().split(/\s+/).map(Number))[0];
	return { t: performance.now(), cpu: Number(/usage_usec (\d+)/.exec(readFileSync(`${group}/cpu.stat`, 'utf8'))[1]), mem: Number(/^anon (\d+)/m.exec(readFileSync(`${group}/memory.stat`, 'utf8'))[1]), rx: net[0], tx: net[8], segments };
};

const encoders = [];
const rows = [];
let failed = false;
const add = async (n) => {
	while (encoders.length < n) {
		const p = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-stream_loop', '-1', '-i', file('in.flv'), '-c', 'copy', '-f', 'flv', `rtmps://localhost:8443/live/${randomUUID()}.1.${'a'.repeat(32)}`], { stdio: 'inherit' });
		p.on('exit', () => (p.gone = true));
		encoders.push(p);
		await sleep(100);
	}
};
const measure = async (name, n, during = async () => sleep(SECONDS * 1000)) => {
	let peak = 0;
	const watch = setInterval(() => (peak = Math.max(peak, read().mem)), 500);
	const a = read();
	await during();
	const b = read();
	clearInterval(watch);
	const s = (b.t - a.t) / 1000;
	const st = status();
	const row = { case: name, streams: st.streams, 'CPU % of one core': +((b.cpu - a.cpu) / s / 1e4).toFixed(1), 'peak memory MB': Math.round(Math.max(peak, b.mem) / 1e6), 'in Mbit/s': +(((b.rx - a.rx) * 8) / s / 1e6).toFixed(1), 'out Mbit/s': +(((b.tx - a.tx) * 8) / s / 1e6).toFixed(1), 'segments stored / due': `${b.segments - a.segments} / ${Math.round((n * s) / 2)}`, 'dropped ever': st.segmentsDropped };
	rows.push(row);
	if (st.streams !== n || encoders.some((p) => p.gone)) failed = true;
	return row;
};
try {
	const steady = async (n) => {
		await add(n);
		await sleep(12_000);
		const row = await measure('steady', n);
		// Two segments a stream may fall either side of the window
		if (Number(row['segments stored / due'].split(' / ')[0]) < (n * SECONDS) / 2 - n * 2) failed = true;
	};
	const outage = (seconds, n) =>
		measure(`edge down ${seconds} s, then back`, n, async () => {
			down = true;
			await sleep(seconds * 1000);
			down = false;
			await sleep(20_000);
		});
	await steady(LIMIT);
	await outage(COVERED, LIMIT);
	if (status().segmentsDropped) failed = true;
	// Twice what the server is set to take: it may drop video while the edge is away, but not fall over
	await steady(LIMIT * 2);
	await outage(COVERED + 10, LIMIT * 2);
	if (rows.some((r) => r['peak memory MB'] > megabytes * 0.95)) failed = true;
} finally {
	for (const p of encoders) p.kill('SIGKILL');
	console.log(sh('docker', 'logs', '--tail', '5', 'relay-load'));
	sh('docker', 'rm', '-f', 'relay-load');
	edge.closeAllConnections();
	edge.close();
}
const cols = Object.keys(rows[0]);
const cpu = readFileSync('/proc/cpuinfo', 'utf8').match(/model name\s*: (.*)/)?.[1];
console.log(`\n### Load: one processor (${cpu}), ${memory} memory, ${KBPS / 1000} Mbit/s a stream\n\n| ${cols.join(' | ')} |\n|${cols.map(() => '---').join('|')}|\n${rows.map((r) => `| ${cols.map((c) => r[c]).join(' | ')} |`).join('\n')}\n`);
process.exit(failed ? 1 : 0);
