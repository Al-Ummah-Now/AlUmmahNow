# @al-ummah/mcp: the agent connector

A remote [Model Context Protocol](https://modelcontextprotocol.io) server at
`https://mcp.alummahnow.net/mcp` (QA: `mcp.qa.alummahnow.net`, stage: `mcp.stage.alummahnow.net`).
It lets an AI assistant that a person connects (Claude, ChatGPT, the `aun` CLI) work in that
person's Studio, with that person's own access and nothing more. Spec: wiki
`epics/AUN-AGENTS-agent-access-mcp-cli.md`.

## How a call works

1. The assistant signs the person in with OAuth 2.1 at the Auth server and gets a token whose
   audience is this server (`/.well-known/oauth-protected-resource/mcp` points it there). Without
   a token, or with one for another audience, the server answers 401 with the
   `WWW-Authenticate` challenge (RFC 9728, RFC 6750).
2. For each tool call the server exchanges that token at the Auth server (RFC 8693 token
   exchange, as the confidential gateway client) for a short-lived token for the videos API, and
   calls the API through the `API_VIDEOS` service binding with the shared
   [`@al-ummah/api-client`](../../packages/api-client). The videos API applies the same agent
   gate as for any agent token: the admin switch, scopes, the block list, channel roles and
   limits.
3. Revoked apps, sessions and people are refused here and again at the exchange.

## Protocol

- **2026-07-28**: stateless; `server/discover`, `tools/list`, `tools/call`. The
  `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers must match the body. Questions the
  server needs answered (which channel, "are you sure?") come back as `input_required` with a
  signed `requestState`.
- **2025-11-25 and older**: `initialize` opens an optional session (KV, one hour, bound to the
  person and the app); confirmations use a single-use `confirm_token`.
- Browser callers must come from an allowed origin (`ALLOWED_ORIGINS`).

## Tools

Tools come from providers (`src/tools/registry.ts`). The remote provider has:

| Group | Tools |
|---|---|
| A: channels | `aun_whoami`, `aun_list_channels`, `aun_get_channel`, `aun_create_channel`, `aun_update_channel`, `aun_list_channel_members`, `aun_manage_channel_members`, `aun_manage_channel_invites`, `aun_manage_move_offers`, `aun_manage_brand_kit`, `aun_manage_upload_defaults` |
| B: uploads | `aun_initiate_upload`, `aun_pull_video_from_url`, `aun_initiate_batch_upload`, `aun_get_upload_status`, `aun_upload_thumbnail` |
| C: videos | `aun_list_content`, `aun_get_video`, `aun_update_video`, `aun_set_chapters`, `aun_manage_audio_tracks`, `aun_publish_or_schedule`, `aun_bulk_videos`, `aun_delete_video`, `aun_restore_video`, `aun_review_action`, `aun_manage_notes` |
| D: captions | `aun_list_captions`, `aun_upload_captions`, `aun_start_caption_job`, `aun_manage_caption_titles`, `aun_manage_quran_settings` |
| E: playlists, live, comments | `aun_manage_playlists`, `aun_manage_live_streams`, `aun_moderate_live_chat`, `aun_moderate_comments` |

`tools/list` shows only the tools the token's scopes allow (`aun_whoami` always). Titles,
descriptions and messages are in English and Arabic (`X-App-Locale` or the token's locale).
Writes take an optional `idempotency_key`; destructive ones ask for confirmation. Making an
existing video public needs `videos:publish` and the person's confirmation. One video goes to Trash
without a confirmation (30 days to restore); several, or deleting all notes, are confirmed.
Permanent deletes are not tools. A live stream's key comes back masked unless `reveal_secret` is
true (logged); ending a stream, or deleting one that is live, is confirmed.

## Develop

```bash
pnpm --filter @al-ummah/shared-types build
pnpm --filter @al-ummah/api-client build
pnpm --filter @al-ummah/mcp test        # unit tests, no network
pnpm --filter @al-ummah/mcp type-check
pnpm --filter @al-ummah/mcp lint
```

Bindings and secrets are in `wrangler.jsonc` (production and `env.stage`) and `wrangler.qa.jsonc`.
The gateway client secret and the state-signing key live in the Secrets Store.
