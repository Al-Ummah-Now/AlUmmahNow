import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Io, RunResult } from '../src/io';

export interface FakeIo extends Io {
	stdout: string[];
	stderr: string[];
	opened: string[];
	runs: { command: string; args: readonly string[]; input?: string }[];
}

export type Route = (request: Request) => Response | Promise<Response>;

export function tempDir(): string {
	return mkdtempSync(join(tmpdir(), 'aun-'));
}

export function jwt(payload: Record<string, unknown>): string {
	const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
	return `${b({ alg: 'ES256', typ: 'JWT' })}.${b(payload)}.sig`;
}

export function fakeIo(options: {
	fetch?: Route;
	env?: Record<string, string>;
	interactive?: boolean;
	answers?: string[];
	run?: (command: string, args: readonly string[], input?: string) => RunResult | Promise<RunResult>;
	openUrl?: (url: string) => Promise<boolean>;
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	lines?: string[];
}): FakeIo {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const opened: string[] = [];
	const runs: FakeIo['runs'] = [];
	const answers = [...(options.answers ?? [])];
	return {
		stdout,
		stderr,
		opened,
		runs,
		out: (t) => stdout.push(t),
		err: (t) => stderr.push(t),
		debug: () => undefined,
		interactive: options.interactive ?? false,
		ask: async () => answers.shift() ?? null,
		stdinLines: async function* () {
			for (const l of options.lines ?? []) yield l;
		},
		env: { XDG_CONFIG_HOME: tempDir(), AUN_CREDENTIAL_STORE: 'file', AUN_KEYRING_PASSPHRASE: 'test passphrase', ...options.env },
		platform: 'linux',
		homedir: '/nonexistent',
		fetch: async (input, init) => {
			if (!options.fetch) throw new Error('no network in tests');
			return options.fetch(new Request(input as string | URL | Request, init));
		},
		now: options.now ?? (() => Date.now()),
		...(options.sleep ? { sleep: options.sleep } : {}),
		run: async (command, args, input) => {
			runs.push({ command, args, input });
			return options.run ? options.run(command, args, input) : { code: 127, stdout: '', stderr: 'not found' };
		},
		openUrl: async (url) => {
			opened.push(url);
			return options.openUrl ? options.openUrl(url) : true;
		},
	};
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
