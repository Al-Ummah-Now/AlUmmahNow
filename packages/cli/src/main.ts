/**
 * aun: Al Ummah Now Studio from a terminal or an AI agent (wiki AUN-AGENTS §3.1, §5.2).
 * Exit codes: 0 done, 1 failed, 2 needs a choice or a fix to the command.
 */
import { isApiClientError } from '@al-ummah/api-client';
import { Args, parseArgs, UsageError } from './args';
import * as auth from './commands/auth';
import * as captionCommands from './commands/captions';
import * as channels from './commands/channels';
import { collaborations, collaborators } from './commands/collaborations';
import * as content from './commands/content';
import * as engage from './commands/engage';
import * as reach from './commands/reach';
import { mcp } from './commands/mcp';
import * as videos from './commands/videos';
import { CliError, Context, describeError, VERSION } from './context';
import { langFrom, t, type Lang } from './copy';
import type { Io } from './io';

type Command = (ctx: Context) => Promise<void>;

/** What `aun` can use (the --scope to sign in with when a command needs more than the defaults). */
const ALL_SCOPES = 'videos:read videos:write videos:publish videos:delete channels:read channels:write captions:write playlists:write live:write comments:moderate analytics:read social:write import:write sites:write';

/** The `--brand` and `--profile` this command had, to sign in again with. */
function signInFlags(argv: readonly string[]): string {
	const i = argv.indexOf('--profile');
	const inline = argv.find((a) => a.startsWith('--profile='));
	const name = inline ? inline.slice('--profile='.length) : i !== -1 ? argv[i + 1] : undefined;
	const b = argv.indexOf('--brand');
	const brand = argv.find((a) => a.startsWith('--brand='))?.slice('--brand='.length) ?? (b !== -1 ? argv[b + 1] : undefined);
	return `${brand ? ` --brand ${brand}` : ''}${name && name !== 'default' ? ` --profile ${name}` : ''}`;
}

/** `aun <group> <command>` → handler; a group's handler gets the rest as positionals. */
const COMMANDS: Record<string, Record<string, Command> | Command> = {
	auth: { login: auth.login, logout: auth.logout, whoami: auth.whoami },
	channels: {
		list: channels.list,
		get: channels.get,
		create: channels.create,
		update: channels.update,
		members: channels.members,
		invites: channels.invites,
		transfer: channels.transfer,
		quran: captionCommands.quran,
	},
	studio: { 'brand-kit': channels.brandKit },
	defaults: channels.defaults,
	videos: {
		upload: videos.upload,
		'batch-upload': videos.batchUpload,
		pull: videos.pull,
		status: videos.status,
		thumbnail: videos.thumbnail,
		list: content.list,
		get: content.get,
		update: content.update,
		chapters: content.chapters,
		audio: content.audio,
		publish: content.publish,
		schedule: content.schedule,
		premiere: content.premiere,
		bulk: content.bulk,
		delete: content.trash,
		restore: content.restore,
		reprocess: content.reprocess,
		review: content.review,
		collaborators,
	},
	collaborations,
	notes: content.notes,
	captions: captionCommands.captions,
	playlists: engage.playlists,
	live: engage.live,
	comments: engage.comments,
	posts: reach.posts,
	cards: reach.cards,
	analytics: reach.analytics,
	import: { youtube: reach.importYoutube },
	social: reach.social,
	sites: reach.sites,
	mcp,
};

function resolve(positionals: string[]): { command: Command; rest: string[]; name: string } | null {
	const [group, sub, ...rest] = positionals;
	if (!group) return null;
	const entry = COMMANDS[group];
	if (!entry) return null;
	if (typeof entry === 'function') return { command: entry, rest: positionals.slice(1), name: group };
	const command = sub ? entry[sub] : undefined;
	return command ? { command, rest, name: `${group} ${sub}` } : null;
}

export async function main(argv: readonly string[], makeIo: (verbose: boolean) => Io): Promise<number> {
	const verbose = argv.includes('--verbose');
	const io = makeIo(verbose);
	let lang: Lang = langFrom(undefined, io.env);
	try {
		const parsed = parseArgs(argv);
		const langFlag = parsed.flags.get('lang');
		lang = langFrom(typeof langFlag === 'string' ? langFlag : undefined, io.env);
		parsed.flags.delete('lang');
		parsed.flags.delete('verbose');

		if (parsed.positionals[0] === 'version' || parsed.flags.get('version') !== undefined) {
			io.out(VERSION);
			return 0;
		}
		const found = resolve(parsed.positionals);
		if (!found || parsed.flags.get('help') === true || parsed.positionals[0] === 'help') {
			const asked = parsed.positionals[0];
			if (!found && asked && asked !== 'help') {
				io.err(t(lang, 'unknown_command', { command: parsed.positionals.join(' ') }));
				return 2;
			}
			io.out(t(lang, 'help'));
			return 0;
		}
		const ctx = await Context.create(io, lang, new Args({ ...parsed, positionals: found.rest }));
		await found.command(ctx);
		return 0;
	} catch (error) {
		if (error instanceof UsageError) {
			io.err(t(lang, 'bad_usage', { problem: error.problem, command: argv.filter((a) => !a.startsWith('-')).slice(0, 2).join(' ') }));
			return 2;
		}
		if (error instanceof CliError) {
			io.err(error.message);
			return error.exitCode;
		}
		if (isApiClientError(error)) {
			io.err(describeError(error, lang));
			if (error.code === 'insufficient_scope') io.err(t(lang, 'scope_hint', { flags: signInFlags(argv), scopes: ALL_SCOPES }));
			io.debug(`${error.operationId} ${error.status} ${error.code}`);
			// The person can fix these by changing the command (bad input, wrong channel, a choice)
			return error.status === 400 || error.status === 404 || error.status === 409 || error.status === 422 ? 2 : 1;
		}
		io.err(describeError(error, lang));
		if (error instanceof Error && error.stack) io.debug(error.stack);
		return 1;
	}
}
