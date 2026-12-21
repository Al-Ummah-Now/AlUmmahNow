/**
 * What every command works with: the person's terminal (Io), language, profile, credential store,
 * a videos API client signed in as them, the acting channel and confirmations (wiki AUN-AGENTS
 * §5.1 and §5.4). Errors a person can act on are CliError with an exit code: 1 failed, 2 needs a
 * choice or a fix to the command.
 */
import { createApiClient, isApiClientError, type ApiClient } from '@al-ummah/api-client';
import { brandName, DEFAULT_TENANT_ID, findTenant, listTenants, type TenantId } from '@al-ummah/tenancy';
import { Args, UsageError } from './args';
import { DEFAULT_PROFILE, isProfileName, profileKey, readConfig, type ConfigFile, type Profile } from './config';
import { t, type CopyKey, type Lang } from './copy';
import { knownEnv, type EnvName, type ResourceKind } from './envs';
import type { Io } from './io';
import { openSession, SignInNeeded, type SessionHandle } from './auth/session';
import { openStore, StoreError, type CredentialStore } from './store/index';

declare const __AUN_VERSION__: string;
export const VERSION = typeof __AUN_VERSION__ === 'string' ? __AUN_VERSION__ : '0.0.0-dev';
export const CLIENT_HEADER_VALUE = `aun-cli/${VERSION}`;

export class CliError extends Error {
	constructor(
		readonly exitCode: 1 | 2,
		message: string,
	) {
		super(message);
		this.name = 'CliError';
	}
}

export interface AccessChannel {
	id: string;
	name: string;
	handle?: string;
	role: string;
	isMain: boolean;
}

export class Context {
	readonly profileName: string;
	/** The brand: --brand, else AUN_BRAND, else the one last signed in to with --brand */
	readonly tenantId: TenantId;
	/** The profile's name in the config and the credential store */
	readonly profileKey: string;
	readonly json: boolean;
	readonly yes: boolean;
	/** --channel, read up front so every command accepts it */
	readonly channelFlag: string | undefined;
	private storePromise: Promise<CredentialStore> | null = null;
	private sessions = new Map<ResourceKind, Promise<SessionHandle>>();
	private client: ApiClient | null = null;
	private channelsPromise: Promise<AccessChannel[]> | null = null;

	constructor(
		readonly io: Io,
		readonly lang: Lang,
		readonly args: Args,
		readonly config: ConfigFile,
	) {
		const name = args.str('profile') ?? io.env.AUN_PROFILE ?? DEFAULT_PROFILE;
		if (!isProfileName(name)) throw new UsageError(`Invalid profile name ${name}`);
		this.profileName = name;
		const brand = args.str('brand') ?? io.env.AUN_BRAND;
		if (brand && !findTenant(brand)) throw new UsageError(t(lang, 'bad_brand', { brand, brands: listTenants().map((b) => b.id).join(', ') }));
		this.tenantId = brand || config.brand || DEFAULT_TENANT_ID;
		this.profileKey = profileKey(name, this.tenantId);
		this.json = args.bool('json');
		this.yes = args.bool('yes');
		this.channelFlag = args.str('channel');
	}

	static async create(io: Io, lang: Lang, args: Args): Promise<Context> {
		return new Context(io, lang, args, await readConfig(io));
	}

	t(key: CopyKey, vars: Record<string, string | number> = {}): string {
		return t(this.lang, key, vars);
	}

	get profile(): Profile | undefined {
		return this.config.profiles[this.profileKey];
	}

	/** The environment of the signed-in profile (production when the profile has none yet). */
	get envName(): EnvName {
		return this.profile?.env ?? 'production';
	}

	/** The videos API origin of this profile's environment */
	envApi(): string {
		return knownEnv(this.envName, this.tenantId).api;
	}

	/** ` --profile x` for "run aun auth login…" messages (the --mcp ones say --mcp themselves) */
	loginFlags(): string {
		const profile = this.profileName !== DEFAULT_PROFILE ? ` --profile ${this.profileName}` : '';
		return this.tenantId !== DEFAULT_TENANT_ID ? ` --brand ${this.tenantId}${profile}` : profile;
	}

	/** The open brand's name, or '' while there is only one. */
	brandShown(): string {
		const tenant = listTenants().length > 1 ? findTenant(this.tenantId) : null;
		return tenant ? brandName(tenant.brand, this.lang) : '';
	}

	async store(): Promise<CredentialStore> {
		this.storePromise ??= openStore(this.io).catch((error: unknown) => {
			throw this.storeError(error);
		});
		return this.storePromise;
	}

	storeError(error: unknown): unknown {
		if (!(error instanceof StoreError)) return error;
		if (error.kind === 'unavailable') return new CliError(1, this.t('store_unavailable'));
		if (error.kind === 'wrong_passphrase') return new CliError(1, this.t('store_wrong_passphrase'));
		return new CliError(1, this.t('store_failed', { reason: error.message }));
	}

	signInError(error: SignInNeeded): CliError {
		const flags = this.loginFlags();
		if (error.kind === 'mcp') return new CliError(1, this.t('mcp_needs_login', { flags }));
		return new CliError(1, this.t(error.reason === 'missing' ? 'not_signed_in' : 'session_ended', { profile: this.profileName, flags }));
	}

	async session(kind: ResourceKind): Promise<SessionHandle> {
		let pending = this.sessions.get(kind);
		if (!pending) {
			pending = (async () => {
				if (!this.profile) throw new SignInNeeded('missing', kind);
				return openSession(this.io, await this.store(), this.profileKey, kind);
			})();
			this.sessions.set(kind, pending);
		}
		return pending.catch((error: unknown) => {
			if (error instanceof SignInNeeded) throw this.signInError(error);
			throw this.storeError(error);
		});
	}

	/** A videos API client signed in as this profile; the token is refreshed per call when due. */
	async api(): Promise<ApiClient> {
		if (this.client) return this.client;
		const session = await this.session('api');
		this.client = createApiClient({
			baseUrl: knownEnv(this.envName, this.tenantId).api,
			token: async () => {
				try {
					return await session.token();
				} catch (error) {
					if (error instanceof SignInNeeded) throw this.signInError(error);
					throw this.storeError(error);
				}
			},
			fetch: (request) => this.io.fetch(request),
			locale: this.lang,
			client: CLIENT_HEADER_VALUE,
		});
		return this.client;
	}

	/** Headers for calls the typed client does not cover (TUS). */
	async authHeaders(channelId?: string): Promise<Record<string, string>> {
		const token = await (await this.session('api')).token().catch((error: unknown) => {
			if (error instanceof SignInNeeded) throw this.signInError(error);
			throw this.storeError(error);
		});
		return {
			Authorization: `Bearer ${token}`,
			'X-App-Locale': this.lang,
			'X-AUN-Client': CLIENT_HEADER_VALUE,
			...(channelId ? { channelId } : {}),
		};
	}

	async channels(): Promise<AccessChannel[]> {
		this.channelsPromise ??= (async () => {
			const res = await (await this.api()).call('get_ChannelAccessList');
			return res.data.map((c) => ({ id: c.id, name: c.name, ...(c.handle ? { handle: c.handle } : {}), role: c.role, isMain: c.isMain }));
		})();
		return this.channelsPromise;
	}

	/**
	 * The channel to act as: --channel, else AUN_CHANNEL, else the profile's default, else the only
	 * channel the person has. With several and none named, exit 2 listing them.
	 */
	async channel(requested?: string): Promise<AccessChannel> {
		const wanted = requested ?? this.channelFlag ?? this.io.env.AUN_CHANNEL ?? this.profile?.channel;
		const list = await this.channels();
		const listing = () => list.map((c) => `  ${c.id}${c.handle ? `  @${c.handle}` : ''}  ${c.name}`).join('\n');
		if (wanted) {
			const found = list.find((c) => c.id === wanted || (c.handle && (`@${c.handle}` === wanted || c.handle === wanted)));
			if (found) return found;
			throw new CliError(2, `${this.t('channel_unknown', { channel: wanted })}\n${listing() || this.t('no_channels')}`);
		}
		if (list.length === 0) throw new CliError(1, this.t('no_channels'));
		if (list.length === 1) return list[0]!;
		throw new CliError(2, `${this.t('channel_required')}\n${listing()}`);
	}

	/** Goes ahead when --yes was given or the person types yes; exit 2 without a terminal. */
	async confirm(message: string): Promise<void> {
		if (this.yes) return;
		// Nobody should delete something on the wrong brand
		const brand = this.brandShown();
		if (brand) message = `${brand}: ${message}`;
		if (!this.io.interactive) throw new CliError(2, this.t('confirm_needed', { message }));
		const answer = await this.io.ask(this.t('confirm_prompt', { message }));
		const a = (answer ?? '').trim().toLowerCase();
		if (a !== 'yes' && a !== 'y' && a !== 'نعم') throw new CliError(1, this.t('cancelled'));
	}

	/** JSON with --json, else the human form. */
	print(data: unknown, human: () => string): void {
		this.io.out(this.json ? JSON.stringify(data, null, 2) : human());
	}
}

/** API errors as a person reads them: the API's own (localized) message and its reference. */
export function describeError(error: unknown, lang: Lang): string {
	if (isApiClientError(error)) {
		if (error.code === 'network_error') return t(lang, 'network_error');
		return error.reference ? `${error.message} (${error.reference})` : error.message;
	}
	return error instanceof Error ? error.message : String(error);
}

/** Pads columns for a table (widths counted in characters; Arabic text is not reshaped). */
export function table(headers: string[], rows: string[][]): string {
	const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
	const line = (cells: string[]) =>
		cells
			.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!)))
			.join('  ')
			.trimEnd();
	return [line(headers), ...rows.map(line)].join('\n');
}
