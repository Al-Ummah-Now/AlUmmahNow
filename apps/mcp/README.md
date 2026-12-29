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
| Collaborations | `aun_list_collaborations`, `aun_manage_collaborators`, `aun_answer_collaboration`, `aun_update_collaboration_settings` |
| D: captions | `aun_list_captions`, `aun_upload_captions`, `aun_start_caption_job`, `aun_manage_caption_titles`, `aun_manage_quran_settings` |
| E: playlists, live, comments | `aun_manage_playlists`, `aun_manage_live_streams`, `aun_moderate_live_chat`, `aun_moderate_comments` |
| E: community, analytics, import, social, sites | `aun_manage_community`, `aun_get_analytics`, `aun_manage_youtube_import`, `aun_manage_social`, `aun_manage_scholar_site` |

`tools/list` shows only the tools the token's scopes allow (`aun_whoami` always). Titles,
descriptions and messages are in English and Arabic (`X-App-Locale` or the token's locale).
Writes take an optional `idempotency_key`; destructive ones ask for confirmation. Making an
existing video public needs `videos:publish` and the person's confirmation. One video goes to Trash
without a confirmation (30 days to restore); several, or deleting all notes, are confirmed.
Permanent deletes are not tools. A live stream's key and a webhook's signing secret come back
masked unless `reveal_secret` is true (logged); ending a stream, or deleting one that is live, is
confirmed, and so are deleting a post, a webhook or a site page, disconnecting a social account,
making a new webhook secret and cancelling a YouTube import. Site settings and pages change only at
the `etag` read (sent as `If-Match`); a stale one answers `changed_elsewhere`.

## Connecting another site (`/connect`)

Connecting YouTube (the import) or a social network needs the person to sign in at that site. The
tool never hands the agent the site's own authorize link: the server keeps it for 10 minutes behind
a random one-use link, `https://mcp…/connect?e=<nonce>`.

- A client that declares URL elicitation (`elicitation: { url: {} }`) gets an `input_required`
  asking the person to open it; the answer finishes the call without starting the sign-in again.
  Any other client gets the link in the result to show the person.
- `GET /connect` first checks the browser's Al Ummah Now sign-in: it goes to Auth as the gateway's
  own client (`aun-mcp-gateway`, `openid` only, PKCE and the client secret), silently when it is
  already signed in, and comes back to `/connect/callback`. When Auth names someone other than the
  person who asked for the link, the link ends and the page says so (403, `identity_mismatch`).
  When it is the same person, this browser (an HttpOnly cookie) may continue.
- Then `GET /connect` shows where the browser is going and a Continue button (a chat app unfurling
  the link uses nothing up); `POST /connect` from the checked browser uses the link and redirects.
  A used or expired link answers 410.
- The account is linked only for the signed-in person who started it: they finish in Studio
  (social confirm, the import's `oauth/finish`), which refuses anyone else.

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
