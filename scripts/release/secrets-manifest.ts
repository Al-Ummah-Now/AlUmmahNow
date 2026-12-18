/**
 * Secrets and client ids each deployed Worker needs, per env (AlUmmahNow).
 * Read by check-secrets.ts and documented in README.md ("Secrets per app").
 * Names and purposes only: never put a value here.
 *
 * When code starts reading a new secret, add it here in the same PR.
 * Production and stage worker names come from apps.ts (checked by check:config);
 * QA names are listed here.
 */
import { APPS } from './apps.ts';

export type EnvName = 'production' | 'qa' | 'stage';

/** Auth D1 (oauth_clients, in AlUmmahNowAuth) for each env. */
export const AUTH_DBS: Record<EnvName, string> = {
	production: 'f7da94a4-bf66-4ec4-9796-886b44ba9119', // al-ummah-now-d1
	qa: '1773bd02-84a8-4e07-9c6f-ebdf1f573afa', // al-ummah-now-d1-qa
	stage: '7652453b-c44d-4e6a-876f-7d772b02f3db', // al-ummah-now-d1-stage
};

export interface RequiredSecret {
	name: string;
	purpose: string;
	/**
	 * A Secrets Store secret that ensure-resources.ts creates (as a placeholder) right before the
	 * deploy: before this release's first deploy it may not exist yet, and that passes.
	 */
	createdOnDeploy?: boolean;
}

export interface WorkerSecrets {
	app: string;
	env: EnvName;
	worker: string;
	required?: RequiredSecret[];
	/** Must NOT be bound in this env (test-only secrets in production). */
	forbidden?: string[];
	/**
	 * Plain vars holding an oauth_clients id; checked against AUTH_DBS[env].
	 * required: the app starts logins with it (web, admin-web). Resource servers
	 * only verify tokens, so their ClientId is checked only when set.
	 */
	clientIdVars?: { name: string; required: boolean }[];
	/** Client ids hard-coded in the app; checked against AUTH_DBS[env]. */
	fixedClientIds?: string[];
}

const INTERNAL_API_KEY: RequiredSecret = {
	name: 'INTERNAL_API_KEY',
	purpose: 'Secrets Store internal-api-key[-qa]; X-API-Key between our Workers and for /internal/* routes',
};

const AUTH_MODERATION_CLIENT_SECRET: RequiredSecret = {
	name: 'AUTH_MODERATION_CLIENT_SECRET',
	purpose:
		'worker secret; client secret of AUTH_MODERATION_CLIENT_ID (moderation requests to auth, docs/admin/AUTH_MODERATION_REQUESTS.md). Set by AlUmmahNowAuth scripts/release/rotate-client-secret.ts',
};

const TURNSTILE_SECRET: RequiredSecret = {
	name: 'TURNSTILE_SECRET',
	purpose: 'Secrets Store turnstile-secret (production) / turnstile-secret-test (QA, stage: Cloudflare\'s always-pass test secret); siteverify of Turnstile tokens (docs/features/bot-protection.md)',
};

const API_VIDEOS_SECRETS: RequiredSecret[] = [
	{ name: 'bunny-stream-key', purpose: 'Secrets Store; Bunny Stream API key (create, upload, update videos)' },
	{ name: 'bunny_stream_library_id', purpose: 'Secrets Store; Bunny Stream library id' },
	{ name: 'BUNNY_TOKEN_KEY', purpose: 'Secrets Store; signs Bunny CDN playback and thumbnail URLs' },
	{ name: 'image_storage_key', purpose: 'Secrets Store; Bunny Storage key for thumbnails and avatars' },
	{ name: 'LIVE_INGEST_SECRET', purpose: 'Secrets Store live-ingest-secret[-qa|-stage]; HMAC key of self-hosted live stream keys (lib/live/providers.ts)' },
	INTERNAL_API_KEY,
	{
		name: 'GOOGLE_OAUTH_CLIENT_SECRET',
		createdOnDeploy: true,
		purpose:
			"Secrets Store google-oauth-client-secret[-qa|-stage]; Move from YouTube's Google OAuth client secret (docs/features/youtube-import.md). Created by ensure-resources.ts as the placeholder `unset` (feature not ready) until the owner pastes Google's value",
	},
	{ name: 'MEDIA_SIGN_KEY', purpose: 'Secrets Store media-sign-key[-qa|-stage]; path tokens of private R2 renditions (shared with apps/media)' },
	TURNSTILE_SECRET,
	{ name: 'VAPID_PUBLIC_KEY', purpose: 'Secrets Store vapid-public-key[-qa|-stage]; Web Push VAPID public key served by GET /api/devices/webpush-key (the processor holds the pair), #1287' },
	{
		name: 'CSAM_EVIDENCE_KEY',
		purpose: 'Secrets Store csam-evidence-key[-qa|-stage]; AES-256-GCM key(s) of the CSAM evidence store, <version>:<base64 32 bytes>[,...] (lib/csam/crypto.ts, docs/specs/CSAM-RESPONSE.md §4). Never rotate by replacing: append a new version',
	},
	// Translated caption tracks show the channel's Quran Foundation translation edition (AUN-CAPTIONS O7, lib/quran/translations.ts)
	{ name: 'QF_CLIENT_ID', purpose: 'Secrets Store quran-foundation-prod-client-id (all envs); QF OAuth client (translations, content scopes), shared with the processor' },
	{ name: 'QF_CLIENT_SECRET', purpose: 'Secrets Store quran-foundation-prod-client-secret (all envs); QF OAuth client secret' },
	{
		name: 'SOCIAL_TOKEN_KEK',
		purpose: 'Secrets Store social-token-kek[-qa|-stage]; AES-256-GCM key(s) sealing social auto-post tokens, network credentials and webhook secrets, <version>:<base64 32 bytes>[,...] (lib/social/crypto.ts). Never rotate by replacing: append a new version',
	},
];

const CLIENT_REQUIRED = [{ name: 'ClientId', required: true }];
const CLIENT_OPTIONAL = [{ name: 'ClientId', required: false }];

type Make = Omit<WorkerSecrets, 'env' | 'worker' | 'app'>;
/** The app's worker in production, stage (names from apps.ts) and QA. */
function envs(app: string, qa: string, spec: Make): WorkerSecrets[] {
	const rule = APPS.find((a) => a.app === app);
	if (!rule?.production || !rule.stage) throw new Error(`secrets-manifest: ${app} has no production/stage rule in apps.ts`);
	return [
		{ ...spec, app, env: 'production', worker: rule.production.name },
		{ ...spec, app, env: 'qa', worker: qa },
		{ ...spec, app, env: 'stage', worker: rule.stage.name },
	];
}

export const SECRETS_MANIFEST: WorkerSecrets[] = [
	...envs('web', 'al-ummah-web-qa', { required: [{ ...INTERNAL_API_KEY, purpose: 'Secrets Store internal-api-key[-qa|-stage]; X-API-Key for Contact us and WebSocket ticket minting' }], clientIdVars: CLIENT_REQUIRED }),
	...envs('admin-web', 'al-ummah-admin-web-qa', { required: [{ ...INTERNAL_API_KEY, purpose: 'Secrets Store internal-api-key[-qa|-stage]; X-API-Key for browser and SSR error reports and WebSocket ticket minting' }], clientIdVars: CLIENT_REQUIRED }),
	...envs('api-videos', 'videos-qa', { required: API_VIDEOS_SECRETS, clientIdVars: CLIENT_OPTIONAL }),
	...envs('admin-api', 'al-ummah-admin-api-qa', {
		required: [
			INTERNAL_API_KEY,
			{ name: 'RESEND_API_KEY', purpose: 'Secrets Store RESEND_API_KEY (shared with the auth server); Contact us notification, acknowledgement and reply emails' },
			AUTH_MODERATION_CLIENT_SECRET,
			// Contact us (endpoints/contact/ContactSubmit.ts)
			TURNSTILE_SECRET,
			// Scholar sites own domains (lib/sites/saas.ts, #1212)
			{ name: 'SITES_SAAS_TOKEN', purpose: 'Secrets Store sites-saas-token (all envs); Zone SSL and Certificates Edit on alummahnow.org: Cloudflare for SaaS custom hostnames' },
			// Platform settings → Credentials (lib/platform-credentials.ts): mints, stores and revokes the other Cloudflare tokens
			{
				name: 'CF_TOKEN_MANAGER',
				createdOnDeploy: true,
				purpose:
					'Secrets Store cloudflare-token-manager (all envs); account-owned token with API Tokens: Edit and Secrets Store: Edit. Created by ensure-resources.ts as the placeholder `unset` until the owner sets it once',
			},
		],
		// Checked when set: the var arrives with the deploy of the code that reads it
		clientIdVars: [...CLIENT_OPTIONAL, { name: 'AUTH_MODERATION_CLIENT_ID', required: false }],
	}),
	...envs('websocket-server', 'al-ummah-now-comms-qa', { required: [INTERNAL_API_KEY], clientIdVars: CLIENT_OPTIONAL }),
	...envs('processor', 'al-ummah-now-processor-qa', {
		required: [
			INTERNAL_API_KEY,
			// Quran Foundation Content Sync (AUN-CAPTIONS, src/quran): the production QF client in every env (owner 2026-11-13)
			{ name: 'QF_CLIENT_ID', purpose: 'Secrets Store quran-foundation-prod-client-id (all envs); QF OAuth client, scope content.sync.read' },
			{ name: 'QF_CLIENT_SECRET', purpose: 'Secrets Store quran-foundation-prod-client-secret (all envs); QF OAuth client secret' },
			// Push senders (#414, apps/processor/src/push/senders). Created with the value "placeholder"
			// (log-only) until the owner supplies the real one; the binding must exist either way.
			{ name: 'APNS_KEY_P8', purpose: 'Secrets Store apns-key-p8[-qa|-stage]; APNs token auth .p8 key (PKCS#8 PEM)' },
			{ name: 'APNS_KEY_ID', purpose: 'Secrets Store apns-key-id[-qa|-stage]; the .p8 key id (JWT kid)' },
			{ name: 'APPLE_TEAM_ID', purpose: 'Secrets Store apple-team-id[-qa|-stage]; Apple developer team id (JWT iss)' },
			{ name: 'APNS_BUNDLE_IDS', purpose: 'Secrets Store apns-bundle-ids[-qa|-stage]; JSON app → bundle id (or platform → bundle id), the apns-topic' },
			{ name: 'FCM_SERVICE_ACCOUNT', purpose: 'Secrets Store fcm-service-account[-qa|-stage]; Firebase service-account JSON (FCM HTTP v1 OAuth)' },
			{ name: 'FCM_PROJECT_ID', purpose: 'Secrets Store fcm-project-id[-qa|-stage]; Firebase project id (placeholder = the JSON\'s project_id)' },
			{ name: 'WNS_PACKAGE_SID', purpose: 'Secrets Store wns-package-sid[-qa|-stage]; Windows package SID (WNS OAuth client id)' },
			{ name: 'WNS_CLIENT_SECRET', purpose: 'Secrets Store wns-client-secret[-qa|-stage]; WNS client secret' },
			{ name: 'VAPID_PUBLIC_KEY', purpose: 'Secrets Store vapid-public-key[-qa|-stage]; Web Push VAPID public key (base64url, 65-byte P-256 point), #1287' },
			{ name: 'VAPID_PRIVATE_KEY', purpose: 'Secrets Store vapid-private-key[-qa|-stage]; Web Push VAPID private key (base64url, 32 bytes), #1287' },
		],
	}),
	...envs('scheduler', 'al-ummah-scheduler-qa', { required: [INTERNAL_API_KEY] }),
	// R2 delivery (epic #687): api-videos callbacks and private-rendition path tokens
	...envs('media', 'al-ummah-now-media-qa', {
		required: [
			{ ...INTERNAL_API_KEY, purpose: 'Secrets Store internal-api-key[-qa|-stage]; X-API-Key of the calls to api-videos /internal/media' },
			{ name: 'MEDIA_SIGN_KEY', purpose: 'Secrets Store media-sign-key[-qa|-stage]; checks /priv/ path tokens' },
		],
	}),
	// Short links (wiki AUN-SHORT-LINKS): failures reach the Errors page
	...envs('short-links', 'al-ummah-now-short-links-qa', {
		required: [{ ...INTERNAL_API_KEY, purpose: 'Secrets Store internal-api-key[-qa|-stage]; X-API-Key of error reports to admin-api /internal/errors' }],
	}),
	// Agent connector (apps/mcp, wiki AUN-AGENTS): the token exchange at Auth, signed follow-up state, Errors page items
	...envs('mcp', 'al-ummah-now-mcp-qa', {
		required: [
			{ ...INTERNAL_API_KEY, purpose: 'Secrets Store internal-api-key[-qa|-stage]; X-API-Key of error reports to admin-api /internal/errors' },
			{
				name: 'MCP_STATE_KEY',
				purpose: 'Secrets Store mcp-state-key[-qa|-stage]; HMAC key of input_required requestState (GENERATED_SECRETS, "Provision generated secrets" workflow)',
			},
			{
				name: 'AGENT_MCP_CLIENT_SECRET',
				createdOnDeploy: true,
				purpose:
					"Secrets Store mcp-gateway-client-secret[-qa|-stage]; client secret of AGENT_MCP_CLIENT_ID (aun-mcp-gateway, token exchange at Auth). Created by ensure-resources.ts as the placeholder `unset` (exchanges refused) until AlUmmahNowAuth scripts/release/rotate-client-secret.ts --store-secret writes it",
			},
		],
		clientIdVars: [{ name: 'AGENT_MCP_CLIENT_ID', required: true }],
	}),
	// Platform analytics collector (docs/admin/LIVE_OPS.md): Cloudflare GraphQL reads, Errors page items
	...envs('cost-monitor', 'al-ummah-cost-monitor-qa', {
		required: [
			{ ...INTERNAL_API_KEY, purpose: 'Secrets Store internal-api-key[-qa|-stage]; X-API-Key of threshold alerts to admin-api /internal/errors' },
			{ name: 'CF_ANALYTICS_TOKEN', purpose: 'Secrets Store media-cdn-api-token (all envs); Account Analytics Read for the hourly GraphQL query' },
		],
	}),
	// Public status page (docs/status-page/README.md): outage alerts become Errors page items.
	// RESEND_API_KEY (production and stage only) mails an alert directly when the admin itself is down.
	...envs('status', 'al-ummah-status-qa', {
		required: [{ ...INTERNAL_API_KEY, purpose: 'Secrets Store internal-api-key[-qa|-stage]; X-API-Key of outage alerts to admin-api /internal/errors' }],
	}),
];

export interface BuildSecret {
	name: string;
	/** Workflow file whose OpenNext build step reads it */
	workflow: string;
	purpose: string;
}

/**
 * GitHub Actions secrets read at build time (not Worker secrets). Next salts
 * Server Action ids with NEXT_SERVER_ACTIONS_ENCRYPTION_KEY and generates a new
 * key per build when it is unset, so every deploy renamed every action and open
 * pages failed ("Server Action ... was not found on the server"). Stage and
 * production run the same release build, so they share its key.
 * The build steps fail when the secret is missing (docs/release-pipeline/SKEW-PROTECTION.md).
 */
export const BUILD_SECRETS: BuildSecret[] = [
	{ name: 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY', workflow: 'release.yml', purpose: 'Server Action key of the stage + production build (web, admin-web)' },
	{ name: 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY_QA', workflow: 'deploy.yml', purpose: 'Server Action key of the QA build (web, admin-web); PR builds get none' },
];

/** The account's Secrets Store (al-ummah secrets of every env). */
export const SECRETS_STORE_ID = '985716794e4f441c9fea0474e9601aa1';

/** Name suffix of a Secrets Store secret per env (production has none). */
export const STORE_SUFFIX: Record<EnvName, string> = { production: '', stage: '-stage', qa: '-qa' };

export interface GeneratedSecret {
	/** How the value is made; one generator may make several secrets at once (a key pair). */
	generated: 'vapid' | 'kek' | 'hmac';
	/** Base Secrets Store names; the env suffix is added (vapid-public-key-qa). */
	names: Record<string, string>;
	purpose: string;
}

/**
 * Secrets whose values we generate ourselves, not owner credentials. The
 * "Provision generated secrets" workflow (provision-generated-secrets.ts) creates
 * them in SECRETS_STORE_ID for each env, only when absent: it never overwrites,
 * because live state depends on the value (browser push subscriptions are bound
 * to the VAPID public key).
 */
export const GENERATED_SECRETS: GeneratedSecret[] = [
	{
		generated: 'vapid',
		names: { publicKey: 'vapid-public-key', privateKey: 'vapid-private-key' },
		purpose: 'Web Push VAPID key pair (RFC 8292): processor signs and encrypts pushes, api-videos serves the public key',
	},
	{
		generated: 'kek',
		names: { key: 'social-token-kek' },
		purpose:
			'AES-256-GCM key(s) sealing social auto-post tokens and webhook secrets in api-videos (lib/social/crypto.ts), <version>:<base64 32 bytes>[,...]. Never rotate by replacing: append a new version',
	},
	{
		generated: 'hmac',
		names: { key: 'mcp-state-key' },
		purpose:
			'HMAC-SHA-256 key of the agent connector (apps/mcp MCP_STATE_KEY, wiki AUN-AGENTS): signs the requestState of follow-up questions, valid 10 minutes, so replacing it only voids questions in flight',
	},
];
