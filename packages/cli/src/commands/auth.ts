/**
 * aun auth login | logout | whoami. Tokens are never printed (wiki AUN-AGENTS §4.4): there is no
 * command or flag that shows one.
 */
import { UsageError } from '../args';
import { browserLogin, deviceLogin, LoginError } from '../auth/login';
import { claimsOf, parseSession, TokenEndpointError } from '../auth/session';
import { writeConfig } from '../config';
import { CliError, describeError, type Context } from '../context';
import { CLI_CLIENT_ID, envNamed, envOf, knownEnv, type ResourceKind } from '../envs';
import { accountFor } from '../store/index';

const KINDS: readonly ResourceKind[] = ['api', 'mcp'];

export async function login(ctx: Context): Promise<void> {
	const kind: ResourceKind = ctx.args.bool('mcp') ? 'mcp' : 'api';
	const device = ctx.args.bool('device');
	const envArg = ctx.args.str('env') ?? ctx.io.env.AUN_ENV;
	const env = envArg === undefined ? ctx.envName : envNamed(envArg);
	if (!env) throw new UsageError(ctx.t('bad_env', { env: envArg ?? '' }));
	if (!envOf(env, ctx.tenantId)) throw new UsageError(ctx.t('bad_env', { env }));
	const scope = ctx.args.str('scope');
	const brandFlag = ctx.args.str('brand');
	ctx.args.done();

	// The store first: no point signing in when the result cannot be kept
	const store = await ctx.store();
	let session;
	try {
		if (device) {
			const ac = new AbortController();
			const onSignal = () => ac.abort();
			process.on('SIGINT', onSignal);
			process.on('SIGTERM', onSignal);
			try {
				session = await deviceLogin(ctx.io, { tenantId: ctx.tenantId, env, kind, scope, lang: ctx.lang, signal: ac.signal });
			} finally {
				process.off('SIGINT', onSignal);
				process.off('SIGTERM', onSignal);
			}
		} else {
			session = await browserLogin(ctx.io, { tenantId: ctx.tenantId, env, kind, scope, lang: ctx.lang });
		}
	} catch (error) {
		if (error instanceof LoginError) {
			if (error.kind === 'timeout') throw new CliError(1, ctx.t('sign_in_timeout'));
			if (error.kind === 'state') throw new CliError(1, ctx.t('sign_in_state'));
			if (error.kind === 'unsupported') throw new CliError(1, ctx.t('device_unsupported', { env }));
			if (error.kind === 'expired') throw new CliError(1, ctx.t('device_expired'));
			if (error.kind === 'denied') throw new CliError(1, ctx.t('device_denied'));
			if (error.kind === 'cancelled') throw new CliError(1, ctx.t('device_cancelled'));
			if (error.kind === 'network') throw new CliError(1, ctx.t('network_error'));
			throw new CliError(1, ctx.t('sign_in_refused', { reason: error.detail || error.kind }));
		}
		throw error;
	}
	try {
		await store.set(accountFor(ctx.profileKey, kind), JSON.stringify(session));
		// A profile belongs to one environment: a sign-in elsewhere replaces the other one
		const previous = ctx.profile;
		if (previous && previous.env !== env) {
			for (const other of KINDS) if (other !== kind) await store.delete(accountFor(ctx.profileKey, other));
		}
		ctx.config.profiles[ctx.profileKey] = { env, ...(previous?.env === env && previous.channel ? { channel: previous.channel } : {}) };
		// The next commands stay on the brand chosen here
		if (brandFlag) ctx.config.brand = ctx.tenantId;
		await writeConfig(ctx.io, ctx.config);
	} catch (error) {
		throw ctx.storeError(error);
	}
	const who = session.user?.email ?? session.user?.id ?? '';
	ctx.print({ profile: ctx.profileName, env, kind, user: session.user ?? null, scope: session.scope }, () =>
		ctx.t(kind === 'mcp' ? 'signed_in_mcp' : 'signed_in', { env, who, profile: ctx.profileName }),
	);
}

/** Best effort (RFC 7009): the local sign-in is removed even when Auth can't be reached. */
async function revoke(ctx: Context, issuer: string, refreshToken: string): Promise<void> {
	await ctx.io
		.fetch(new URL('/token/revoke', issuer), {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: CLI_CLIENT_ID }),
		})
		.then((res) => {
			if (!res.ok) ctx.io.debug(`revoke answered ${res.status}`);
		})
		.catch(() => ctx.io.debug('revoke: Auth not reachable'));
}

export async function logout(ctx: Context): Promise<void> {
	const kinds: ResourceKind[] = ctx.args.bool('mcp') ? ['mcp'] : [...KINDS];
	ctx.args.done();
	const store = await ctx.store();
	let any = false;
	try {
		for (const kind of kinds) {
			const account = accountFor(ctx.profileKey, kind);
			const session = parseSession(await store.get(account));
			if (session?.refresh_token) await revoke(ctx, knownEnv(session.env, session.tenant).issuer, session.refresh_token);
			if (await store.delete(account)) any = true;
		}
		if (kinds.length === KINDS.length && ctx.profile) {
			delete ctx.config.profiles[ctx.profileKey];
			await writeConfig(ctx.io, ctx.config);
		}
	} catch (error) {
		throw ctx.storeError(error);
	}
	ctx.print({ profile: ctx.profileName, signedOut: any }, () => ctx.t(any ? 'signed_out' : 'signed_out_none', { profile: ctx.profileName }));
}

export async function whoami(ctx: Context): Promise<void> {
	ctx.args.done();
	const session = await ctx.session('api');
	await session.token().catch((error: unknown) => {
		if (error instanceof TokenEndpointError) throw new CliError(1, ctx.t('network_error'));
		throw error;
	});
	const s = session.session();
	const claims = claimsOf(s.access_token);
	let channels: Awaited<ReturnType<Context['channels']>> | null = null;
	try {
		channels = await ctx.channels();
	} catch (error) {
		ctx.io.debug(`channels: ${describeError(error, ctx.lang)}`);
	}
	const store = await ctx.store();
	const mcp = parseSession(await store.get(accountFor(ctx.profileKey, 'mcp')).catch(() => null));
	const scopes = (s.scope || claims.scope || '').split(/\s+/).filter(Boolean);
	const who = s.user?.email ?? s.user?.id ?? '';
	ctx.print(
		{
			profile: ctx.profileName,
			...(ctx.brandShown() ? { brand: ctx.tenantId } : {}),
			env: s.env,
			user: s.user ?? null,
			scopes,
			channels: channels?.map((c) => ({ id: c.id, name: c.name, handle: c.handle ?? null, role: c.role, isMain: c.isMain })) ?? null,
			mcp: { signedIn: !!mcp },
		},
		() =>
			[
				ctx.t('whoami_user', { who }),
				...(ctx.brandShown() ? [ctx.t('whoami_brand', { brand: ctx.brandShown() })] : []),
				ctx.t('whoami_env', { env: s.env, profile: ctx.profileName }),
				ctx.t('whoami_scopes', { scopes: scopes.join(' ') }),
				...(channels ? [ctx.t('whoami_channels', { count: channels.length })] : []),
				ctx.t('whoami_mcp', { state: ctx.t(mcp ? 'state_signed_in' : 'state_signed_out') }),
			].join('\n'),
	);
}
