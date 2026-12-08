/**
 * Everything `aun` reads from or writes to the person's terminal and computer goes through Io, so
 * commands are tested without touching the real ones. Output is the product here (tables, JSON);
 * diagnostics go to stderr only with --verbose, and never carry tokens.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface Io {
	out(text: string): void;
	err(text: string): void;
	/** Debug lines (--verbose) to stderr */
	debug(text: string): void;
	/** Whether a person is at the terminal (prompts allowed) */
	interactive: boolean;
	/** One answered line from the terminal; null without a terminal */
	ask(question: string): Promise<string | null>;
	/** stdin, line by line (aun mcp) */
	stdinLines(): AsyncIterable<string>;
	env: Readonly<Record<string, string | undefined>>;
	platform: NodeJS.Platform;
	homedir: string;
	fetch: typeof fetch;
	now(): number;
	/** Optional abortable wait (tests inject a fast clock) */
	sleep?(ms: number, signal?: AbortSignal): Promise<void>;
	/** Runs a program with `input` on its stdin (secrets never go in argv) */
	run(command: string, args: readonly string[], input?: string): Promise<RunResult>;
	/** Opens a URL in the person's browser; false when no browser could be started */
	openUrl(url: string): Promise<boolean>;
}

export function runProcess(command: string, args: readonly string[], input?: string): Promise<RunResult> {
	return new Promise((resolve) => {
		let stdout = '';
		let stderr = '';
		let child;
		try {
			child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
		} catch (error) {
			resolve({ code: 127, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
			return;
		}
		child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
		child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
		child.on('error', (error) => resolve({ code: 127, stdout, stderr: stderr || error.message }));
		child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
		child.stdin.on('error', () => undefined);
		child.stdin.end(input ?? '');
	});
}

/** The command that opens a URL on each OS (the URL is one argv entry, never through a shell). */
export function openCommand(platform: NodeJS.Platform, url: string): [string, string[]] {
	if (platform === 'darwin') return ['open', [url]];
	if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
	return ['xdg-open', [url]];
}

/** The real terminal and computer. */
export function nodeIo(verbose: boolean): Io {
	const interactive = !!process.stdin.isTTY && !!process.stderr.isTTY;
	return {
		out: (text) => process.stdout.write(`${text}\n`),
		err: (text) => process.stderr.write(`${text}\n`),
		debug: (text) => {
			if (verbose) process.stderr.write(`${text}\n`);
		},
		interactive,
		async ask(question) {
			if (!interactive) return null;
			const rl = createInterface({ input: process.stdin, output: process.stderr });
			try {
				return await rl.question(question);
			} finally {
				rl.close();
			}
		},
		stdinLines: () => createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false }),
		env: process.env,
		platform: process.platform,
		homedir: homedir(),
		fetch: (input, init) => fetch(input, init),
		now: () => Date.now(),
		run: runProcess,
		async openUrl(url) {
			const [cmd, args] = openCommand(process.platform, url);
			return new Promise((resolve) => {
				try {
					const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
					child.on('error', () => resolve(false));
					child.on('spawn', () => {
						child.unref();
						resolve(true);
					});
				} catch {
					resolve(false);
				}
			});
		},
	};
}
