/**
 * aun mcp: the stdio MCP server agents launch (wiki AUN-AGENTS §4.4). Needs its own sign-in
 * (`aun auth login --mcp`); at a terminal with none, it starts that sign-in first.
 */
import { browserLogin } from '../auth/login';
import { accountFor } from '../store/index';
import { CLIENT_HEADER_VALUE, CliError, type Context } from '../context';
import { knownEnv } from '../envs';
import { writeConfig } from '../config';
import { Bridge, type LocalToolSource } from '../mcp/bridge';

/** Local tool sources (AGT-D14). Desktop Studio's joins here with AUN-AGENTS-LOCAL. */
export function localToolSources(): LocalToolSource[] {
	return [];
}

export async function mcp(ctx: Context): Promise<void> {
	ctx.args.done();
	let session;
	try {
		session = await ctx.session('mcp');
	} catch (error) {
		if (!(error instanceof CliError) || !ctx.io.interactive) throw error;
		// At a terminal: sign in for agents now, then serve
		const env = ctx.envName;
		const signedIn = await browserLogin(ctx.io, { tenantId: ctx.tenantId, env, kind: 'mcp', lang: ctx.lang });
		const store = await ctx.store();
		await store.set(accountFor(ctx.profileKey, 'mcp'), JSON.stringify(signedIn)).catch((e: unknown) => {
			throw ctx.storeError(e);
		});
		if (!ctx.profile) {
			ctx.config.profiles[ctx.profileKey] = { env };
			await writeConfig(ctx.io, ctx.config);
		}
		session = await ctx.session('mcp');
	}
	const url = knownEnv(session.session().env, ctx.tenantId).mcp;
	ctx.io.debug(ctx.t('mcp_ready', { url }));
	const bridge = new Bridge(ctx.io, { url, token: () => session.token(), lang: ctx.lang, client: CLIENT_HEADER_VALUE, sources: localToolSources() });
	await bridge.serve(ctx.io.stdinLines());
}
