/**
 * The environments `aun` can sign in to. Each has one Auth server and two resources (RFC 8707): the
 * videos API, which `aun` itself calls, and the agent connector (MCP), which `aun mcp` bridges to.
 */
export type EnvName = 'production' | 'stage' | 'qa';

export interface EnvConfig {
	name: EnvName;
	issuer: string;
	/** The videos API: its origin is also its resource (token audience) */
	api: string;
	/** The agent connector's resource, with its path */
	mcp: string;
}

export const ENVS: Record<EnvName, EnvConfig> = {
	production: { name: 'production', issuer: 'https://auth.alummahnow.net', api: 'https://videos.api.alummahnow.net', mcp: 'https://mcp.alummahnow.net/mcp' },
	stage: { name: 'stage', issuer: 'https://auth.stage.alummahnow.net', api: 'https://videos.api.stage.alummahnow.net', mcp: 'https://mcp.stage.alummahnow.net/mcp' },
	qa: { name: 'qa', issuer: 'https://auth.qa.alummahnow.net', api: 'https://videos.api.qa.alummahnow.net', mcp: 'https://mcp.qa.alummahnow.net/mcp' },
};

/** The public PKCE client registered at Auth for `aun` (AlUmmahNowAuth migration 0058), the same id everywhere. */
export const CLI_CLIENT_ID = 'aun-cli';

/** `prod` is accepted for `production`. */
export function envNamed(value: string | undefined): EnvName | null {
	const v = (value ?? '').trim().toLowerCase();
	if (v === 'prod' || v === 'production') return 'production';
	if (v === 'stage' || v === 'qa') return v;
	return null;
}

/** Which of the two resources a stored sign-in is for. */
export type ResourceKind = 'api' | 'mcp';

export function resourceOf(env: EnvConfig, kind: ResourceKind): string {
	return kind === 'api' ? env.api : env.mcp;
}
