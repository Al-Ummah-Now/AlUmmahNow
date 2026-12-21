/**
 * Profiles: named sign-ins, each for one brand and one environment, with an optional default channel. Kept in
 * <config dir>/config.json (no secrets: tokens live in the credential store, src/store).
 *
 *   macOS / Linux  $XDG_CONFIG_HOME/alummahnow or ~/.config/alummahnow
 *   Windows        %APPDATA%\alummahnow
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_TENANT_ID, findTenant, type TenantId } from '@al-ummah/tenancy';
import type { EnvName } from './envs';
import type { Io } from './io';

export interface Profile {
	env: EnvName;
	/** Channel id used when a command names none and AUN_CHANNEL is unset */
	channel?: string;
}

export interface ConfigFile {
	version: 1;
	/** By profileKey */
	profiles: Record<string, Profile>;
	/** The brand the last `aun auth login --brand` chose; none: Al Ummah Now */
	brand?: TenantId;
}

export const DEFAULT_PROFILE = 'default';
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isProfileName(name: string): boolean {
	return PROFILE_NAME.test(name);
}

/** A saved sign-in's name in the config, the credential store and the locks: a brand other than Al Ummah Now in front. */
export function profileKey(profile: string, tenantId: TenantId = DEFAULT_TENANT_ID): string {
	return tenantId === DEFAULT_TENANT_ID ? profile : `${tenantId}.${profile}`;
}

/** Neither a brand's ID nor a profile name has a dot. One of a brand this version doesn't know is kept too. */
function isProfileKey(key: string): boolean {
	const [first, second, ...rest] = key.split('.');
	return rest.length === 0 && (second === undefined ? isProfileName(first!) : /^[a-z][a-z0-9-]{1,30}$/.test(first!) && isProfileName(second));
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
			if (isProfileKey(name) && p && (p.env === 'production' || p.env === 'stage' || p.env === 'qa')) {
				profiles[name] = { env: p.env, ...(typeof p.channel === 'string' ? { channel: p.channel } : {}) };
			}
		}
		const brand = typeof parsed.brand === 'string' && findTenant(parsed.brand) ? parsed.brand : undefined;
		return { version: 1, profiles, ...(brand ? { brand } : {}) };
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
