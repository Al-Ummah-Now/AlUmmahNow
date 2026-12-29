/**
 * Command-line arguments: positionals, `--name value`, `--name=value` and boolean switches. A
 * value flag given twice keeps the last one, except the ones listed as repeatable. `--` ends the
 * options.
 */

/** Flags that take no value. */
export const SWITCHES = new Set([
	'json',
	'yes',
	'verbose',
	'help',
	'mcp',
	'device',
	'draft',
	'short',
	'resume',
	'include-activity',
	'keep-contact-email',
	'default',
	'version',
	'allow-downloads',
	'no-allow-downloads',
	'summary',
	'trash',
	'chapters',
	'recitation',
	'schedule',
	'no-reciter',
	'cancel',
	'notify',
	'no-chat',
	'all-failed',
	'replace',
	'replace-upload',
	'private',
	'reveal-key',
	'retry',
	'on',
	'off',
	'captions',
	'reveal-secret',
	'share-analytics',
	'refuse-channel',
]);

/** Flags that may be given more than once (each value kept). */
export const REPEATABLE = new Set(['tab', 'link']);

export interface Parsed {
	positionals: string[];
	flags: Map<string, string | true>;
	lists: Map<string, string[]>;
}

export class UsageError extends Error {
	constructor(readonly problem: string) {
		super(problem);
		this.name = 'UsageError';
	}
}

export function parseArgs(argv: readonly string[]): Parsed {
	const positionals: string[] = [];
	const flags = new Map<string, string | true>();
	const lists = new Map<string, string[]>();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === '--') {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (arg === '-h') {
			flags.set('help', true);
			continue;
		}
		if (!arg.startsWith('--') || arg === '--') {
			positionals.push(arg);
			continue;
		}
		const eq = arg.indexOf('=');
		const name = arg.slice(2, eq === -1 ? undefined : eq);
		if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new UsageError(`Unknown option ${arg}`);
		let value: string | true;
		if (SWITCHES.has(name)) {
			if (eq !== -1) throw new UsageError(`--${name} takes no value`);
			value = true;
		} else if (eq !== -1) {
			value = arg.slice(eq + 1);
		} else {
			const next = argv[i + 1];
			if (next === undefined || (next.startsWith('--') && next.length > 2)) throw new UsageError(`--${name} needs a value`);
			value = next;
			i++;
		}
		if (REPEATABLE.has(name) && typeof value === 'string') lists.set(name, [...(lists.get(name) ?? []), value]);
		flags.set(name, value);
	}
	return { positionals, flags, lists };
}

/** Reads typed values out of Parsed, and fails on any flag a command did not read. */
export class Args {
	private readonly used = new Set<string>();
	constructor(private readonly parsed: Parsed) {}

	get positionals(): readonly string[] {
		return this.parsed.positionals;
	}

	str(name: string): string | undefined {
		this.used.add(name);
		const v = this.parsed.flags.get(name);
		if (v === true) throw new UsageError(`--${name} needs a value`);
		return v;
	}

	bool(name: string): boolean {
		this.used.add(name);
		return this.parsed.flags.get(name) === true;
	}

	list(name: string): string[] {
		this.used.add(name);
		return this.parsed.lists.get(name) ?? [];
	}

	int(name: string, min: number, max: number): number | undefined {
		const raw = this.str(name);
		if (raw === undefined) return undefined;
		const n = Number(raw);
		if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
		return n;
	}

	oneOf<T extends string>(name: string, values: readonly T[]): T | undefined {
		const raw = this.str(name);
		if (raw === undefined) return undefined;
		if (!values.includes(raw as T)) throw new UsageError(`--${name} must be one of ${values.join(', ')}`);
		return raw as T;
	}

	/** Throws on flags no one read (a typo must not be silently ignored). */
	done(): void {
		for (const name of this.parsed.flags.keys()) {
			if (!this.used.has(name)) throw new UsageError(`Unknown option --${name}`);
		}
	}
}
