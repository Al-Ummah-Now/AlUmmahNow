/**
 * Real OBS Studio on a virtual display (Linux: obs-studio, xvfb, x11-xserver-utils), set up the way a creator does it:
 * Settings > Stream > Custom with the server and stream key from Studio, OBS's own defaults for everything else, and the
 * profile files Al Ummah Now Studio exports (service.json, basic.ini). It films the whole display.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SCREEN = '1920x1080';

/** A display of its own; the background colour is what the tests change to see how long a picture takes. */
export async function startDisplay(name = ':87') {
	// -noreset: without it the colour is gone as soon as xsetroot, the only program on the display, ends
	const x = spawn('Xvfb', [name, '-screen', '0', `${SCREEN}x24`, '-nolisten', 'tcp', '-noreset'], { stdio: 'ignore' });
	const env = { ...process.env, DISPLAY: name };
	const colour = (c: string) => new Promise<boolean>((resolve) => spawn('xsetroot', ['-solid', c], { env, stdio: 'ignore' }).on('exit', (code) => resolve(code === 0)));
	for (let i = 0; i < 50 && !(await colour('#ff0000')); i++) await new Promise((r) => setTimeout(r, 200));
	return { name, colour, stop: () => x.kill() };
}

export function startObs(display: string, server: string, key: string) {
	const home = mkdtempSync(join(tmpdir(), 'obs-'));
	const config = join(home, 'obs-studio');
	const put = (path: string, text: string | object) => {
		mkdirSync(join(config, path, '..'), { recursive: true });
		writeFileSync(join(config, path), typeof text === 'string' ? text : JSON.stringify(text), { mode: 0o600 });
	};
	const first = '[General]\nFirstRun=true\nInfoIncrement=1000\nEnableAutoUpdates=false\n\n[Basic]\nProfile=Test\nProfileDir=Test\nSceneCollection=Test\nSceneCollectionFile=Test\n';
	put('global.ini', first);
	put('user.ini', first);
	put('basic/profiles/Test/service.json', { type: 'rtmp_custom', settings: { server, key, use_auth: false } });
	put('basic/profiles/Test/basic.ini', [
		'[General]', 'Name=Test', '', '[Video]', 'BaseCX=1920', 'BaseCY=1080', 'OutputCX=1280', 'OutputCY=720', 'FPSType=0', 'FPSCommon=30', '',
		'[Output]', 'Mode=Simple', '', '[SimpleOutput]', 'VBitrate=4500', 'StreamEncoder=x264', 'ABitrate=128', 'Preset=veryfast', '',
	].join('\n'));
	const source = (id: string, name: string, settings: object) => ({ id, versioned_id: id, name, settings, enabled: true, mixers: 0, sync: 0, flags: 0, volume: 1, balance: 0.5, muted: false, hotkeys: {}, private_settings: {} });
	put('basic/scenes/Test.json', {
		name: 'Test', current_scene: 'Scene', current_program_scene: 'Scene', scene_order: [{ name: 'Scene' }],
		sources: [
			source('xshm_input', 'Display', { screen: 0, show_cursor: false }),
			source('scene', 'Scene', { id_counter: 1, custom_size: false, items: [{ id: 1, name: 'Display', visible: true, locked: false, rot: 0, align: 5, pos: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, bounds_type: 0, bounds_align: 0, bounds: { x: 0, y: 0 }, crop_left: 0, crop_top: 0, crop_right: 0, crop_bottom: 0 }] }),
		],
	});
	let log = '';
	const p = spawn('obs', ['--multi', '--profile', 'Test', '--collection', 'Test', '--startstreaming', '--disable-shutdown-check'], {
		env: { ...process.env, DISPLAY: display, HOME: home, XDG_CONFIG_HOME: home, XDG_RUNTIME_DIR: home, QT_QPA_PLATFORM: 'xcb', LIBGL_ALWAYS_SOFTWARE: '1' },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (log += d));
	const ended = new Promise<number | null>((resolve) => p.on('exit', (code) => resolve(code)));
	return {
		ended,
		/** OBS's own log, without the key. */
		log: () => log.replaceAll(key, '***'),
		async stop() {
			p.kill('SIGTERM');
			await Promise.race([ended, new Promise((r) => setTimeout(r, 5000))]);
			p.kill('SIGKILL');
			rmSync(home, { recursive: true, force: true });
		},
	};
}
