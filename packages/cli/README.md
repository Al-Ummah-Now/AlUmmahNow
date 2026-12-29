# aun: the Al Ummah Now command line

`@al-ummah/cli` is Al Ummah Now Studio from a terminal, a script or an AI agent (wiki
`epics/AUN-AGENTS-agent-access-mcp-cli.md` §4.4 and §5.2). It signs in as you, with your own
access, and acts as one of your channels. It also runs `aun mcp`, the stdio MCP server that agents
on your computer (Claude Code, Codex and others) launch to reach the agent connector.

Agent access must be on for your account and environment (Auth `AGENT_ACCESS`, the `agentAccess`
feature). Until then sign-in or calls are refused.

## Install and build

Node 22 or later. In the monorepo:

```bash
pnpm --filter @al-ummah/shared-types build && pnpm --filter @al-ummah/api-client build
pnpm --filter @al-ummah/cli build        # dist/aun.mjs, one file with no dependencies
node packages/cli/dist/aun.mjs help
```

## Sign in

```bash
aun auth login                       # browser sign-in, tokens for the videos API
aun auth login --device              # device code sign-in for headless machines (SSH, CI)
aun auth login --mcp                 # a separate sign-in for agents (aun mcp)
aun auth login --device --mcp        # device code sign-in for agents
aun auth login --env qa --profile qa # another environment under its own profile
aun auth whoami
aun auth logout [--mcp]
```

Sign-in is OAuth 2.1 with PKCE (S256) in your browser; the answer comes back to
`http://127.0.0.1:<free port>/callback` (RFC 8252). On a machine with no browser, `--device` uses
the OAuth 2.0 device authorization grant (RFC 8628): `aun` discovers the issuer's
`device_authorization_endpoint`, prints the code and verification link to `stderr` (keeping
`stdout` clean for `--json`), and polls `/token` until approved. Each sign-in names one resource
(RFC 8707): the videos API, or with `--mcp` the agent connector. You see the consent screen and can
narrow what `aun` may do. By default it asks for `videos:read videos:write channels:read`;
`--scope` asks for others.

Tokens are never printed. They are kept per profile in the OS credential store, one entry each for
the API and for agents (`aun:<profile>:api`, `aun:<profile>:mcp`, service `alummahnow-aun`):

| OS | Store |
|---|---|
| macOS | Keychain (`security`) |
| Linux | Secret Service (`secret-tool`, needs a desktop session bus) |
| Windows | Credential Manager |

On a server with no credential store, set `AUN_KEYRING_PASSPHRASE`: sign-ins then go in
`<config dir>/credentials.enc` (0600), each entry AES-256-GCM with a key derived from the
passphrase (scrypt). With neither, `aun` refuses to sign in rather than leave tokens readable.
`AUN_CREDENTIAL_STORE=keychain|file` picks one. Profiles (environment and default channel, no
secrets) are in `<config dir>/config.json`; the config dir is `$XDG_CONFIG_HOME/alummahnow`,
`~/.config/alummahnow` or `%APPDATA%\alummahnow`.

Access tokens are refreshed when due, under a lock shared by every `aun` process of the profile
(refresh tokens rotate), and the new refresh token is saved back. Signing out revokes the refresh
token (RFC 7009) and removes the entries.

## Acting channel

Commands that act on a channel use `--channel <id|@handle>`, else `AUN_CHANNEL`, else the profile's
default channel, else your only channel. With several and none named, `aun` exits with code 2 and
lists them.

## Commands

`aun help` lists them all (`--lang ar` in Arabic). Highlights:

```bash
aun channels list
aun videos upload talk.mp4 --title "Friday talk" --visibility unlisted
aun videos batch-upload part1.mp4 part2.mp4 part3.mp4
aun videos pull https://example.com/talk.mp4 --title "Friday talk"
aun videos status <videoId>
aun videos thumbnail <videoId> cover.jpg
aun videos list --status drafts
aun videos update <videoId> --title-ar "عنوان" --tags tafsir,seerah
aun videos chapters set <videoId> --file chapters.txt      # "0:00 Opening" per line
aun videos audio add <videoId> dub-en.mp3 --language en
aun videos schedule <videoId> --at 2026-12-10T09:00:00+03:00
aun videos bulk update --ids v1,v2 --add-tags ramadan
aun videos delete <videoId>                                # to Trash, 30 days to restore
aun notes export --out notes.md
aun captions upload <videoId> ar.vtt --language ar --default
aun captions translate <videoId> --from ar --to en,ur      # uses caption minutes; each language is a new version
aun captions list <videoId>                                # every version, and which one viewers see
aun captions version publish <videoId> <versionId>
aun channels quran set --language en --translation <id>
aun playlists add <playlistId> --ids v1,v2
aun live ingest <streamId>                                 # key hidden unless --reveal-key
aun comments inbox --tab held
aun posts create --text "Ramadan timetable" --images a.jpg,b.jpg
aun cards publish --quran 2:255 --format portrait
aun analytics top --sort watchTime --from 2026-11-01 --format csv
aun import youtube connect --captions                      # prints the Google sign-in link
aun social connect bluesky --handle name.bsky.social
aun social webhooks add --url https://example.org/hook --events video.published   # secret hidden unless --reveal-secret
aun sites page update <pageId> --file page.json --etag <etag from: aun sites page get>
aun channels members invite --role editor --handle @someone
aun videos collaborators invite <videoId> @someone          # named on the video once it accepts
aun collaborations accept <collaborationId>                # an invitation this channel received
```

- **Uploads resume.** Upload sends a fingerprint of the file (name, size, modified time, SHA-256 of
  its first and last MiB, the same as Studio). Run the same command again after a failure and the
  API hands back the unfinished upload; `aun` continues from the offset the server holds (TUS
  through `POST /api/videos/tus`, chunks of the size the API grants).
- **A visibility left out follows the channel's upload defaults** (AGT-D7).
- **Publishing is confirmed**: making a video public (`update --visibility public`, `publish`,
  `bulk update --visibility public`), moving several videos to Trash and deleting all notes ask
  first. Moving one video to Trash doesn't (30 days to restore); there is no permanent delete.
- **Sign-in scopes**: the default sign-in can read, upload and edit. Publishing, scheduling and
  Trash need `videos:publish` / `videos:delete`; a command that needs more says how to sign in
  with it (`aun auth login --scope "…"`).
- **Audio tracks** upload in 10 MB chunks and continue from what the API already holds.
- **Secrets stay hidden**: a stream key (`--reveal-key`) and a webhook signing secret
  (`--reveal-secret`) print masked unless asked for. A webhook secret is shown only when it is made;
  to see one later, make a new one (`aun social webhooks rotate <id> --reveal-secret`).
- **Sites change at the version read**: `aun sites update` and `aun sites page update` need the
  `--etag` that `get` printed; if someone changed it since, `aun` says to read it again.
- **Changes to a team, an invitation or ownership are confirmed**: type `yes` at the prompt, or pass
  `--yes`. Without a terminal and without `--yes`, `aun` exits 2 and changes nothing. Nobody is made
  owner except through `aun channels transfer offer`, which also needs the channel handle typed.
- **Collaborations**: accepting an invitation, leaving a video (`withdraw`) and removing a channel from one
  are confirmed the same way. `invite` exits 1 when a channel can’t be invited; the others still are.
- **Output**: tables and messages in English or Arabic (`--lang`, `AUN_LANG`, else the system
  locale), or JSON with `--json`. Errors from the API come in the same language.
- **Exit codes**: 0 done, 1 failed, 2 needs a choice or a fix to the command.

## `aun mcp`

```json
{ "mcpServers": { "alummahnow": { "command": "aun", "args": ["mcp"] } } }
```

A stdio-to-Streamable-HTTP bridge to the agent connector (`https://mcp.alummahnow.net/mcp`),
signed in with the profile's `--mcp` sign-in (`--profile` picks another). It passes the
2026-07-28 headers (`Mcp-Method`, `Mcp-Name`, `MCP-Protocol-Version`) and the 2025-11-25 session
id, refreshes its token in memory and never writes a token to stdout. Without a `--mcp` sign-in it
stops and says to run `aun auth login --mcp` (at a terminal it starts that sign-in itself).

Local tool sources plug in beside the remote tools (`LocalToolSource` in `src/mcp/bridge.ts`,
AGT-D14): a source adds its tools to `tools/list`, answers their calls itself and hides the remote
tools it replaces while it is reachable. Desktop Studio's source arrives with
`AUN-AGENTS-LOCAL-desktop-studio-control`.

## Development

```bash
pnpm --filter @al-ummah/cli type-check
pnpm --filter @al-ummah/cli test     # node:test with fakes for the terminal, network and stores
pnpm --filter @al-ummah/cli lint
```

Tests never reach a real server or credential store. Output goes through `src/io.ts`, never the
console. Every message is in `src/copy.ts` in English and Arabic («مرئي» for video, ٠–٩ digits).
