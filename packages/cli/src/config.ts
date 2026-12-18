/**
 * Profiles: named sign-ins, each for one environment, with an optional default channel. Kept in
 * <config dir>/config.json (no secrets: tokens live in the credential store, src/store).
 *
 *   macOS / Linux  $XDG_CONFIG_HOME/alummahnow or ~/.config/alummahnow
 *   Windows        %APPDATA%\alummahnow
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EnvName } from './envs';
import type { Io } from './io';

export interface Profile {
	env: EnvName;
	/** Channel id used when a command names none and AUN_CHANNEL is unset */
	channel?: string;
}

export interface ConfigFile {
	version: 1;
	profiles: Record<string, Profile>;
}

export const DEFAULT_PROFILE = 'default';
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isProfileName(name: string): boolean {
	return PROFILE_NAME.test(name);
}

export function configDir(io: Pick<Io, 'env' | 'platform' | 'homedir'>): string {
	if (io.platform === 'win32') return join(io.env.APPDATA || join(io.homedir, 'AppData', 'Roaming'), 'alummahnow');
	return join(io.env.XDG_CONFIG_HOME || join(io.homedir, '.config'), 'alummahnow');
}

export async function readConfig(io: Pick<Io, 'env' | 'platform' | 'homedir'>): Promise<ConfigFile> {
	try {
		const parsed = JSON.parse(await readFile(join(configDir(io), 'config.json'), 'utf8')) as Partial<ConfigFile>;
		const profiles: Record<string, Profile> = {};
		for (const [name, p] of Object.entries(parsed.profiles ?? {})) {
			if (isProfileName(name) && p && (p.env === 'production' || p.env === 'stage' || p.env === 'qa')) {
				profiles[name] = { env: p.env, ...(typeof p.channel === 'string' ? { channel: p.channel } : {}) };
			}
		}
		return { version: 1, profiles };
	} catch {
		return { version: 1, profiles: {} };
	}
}

export async function writeConfig(io: Pick<Io, 'env' | 'platform' | 'homedir'>, config: ConfigFile): Promise<void> {
	const dir = configDir(io);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, 'config.json');
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, path);
}
