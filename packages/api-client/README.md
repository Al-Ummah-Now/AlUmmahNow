# @al-ummah/api-client

The typed api-videos client that the remote MCP server (`apps/mcp`) and the `aun` CLI share (wiki
AUN-AGENTS §3.1). Both call the same endpoints with the same types, and both read errors the same
way.

- `src/generated/operations.ts` comes from the API contract, `apps/api-videos/openapi/v1.json`. It
  holds every operation's method and path, keyed by operationId, plus the types of its path, query,
  header and body parameters and of its success body. A test fails when the file drifts from the
  contract.
- `src/client.ts` holds `createApiClient()`. It adds the bearer token, `X-App-Locale`,
  `X-AUN-Client`, the acting channel (`channelId`) and `Idempotency-Key`. Every error answer becomes
  an `ApiClientError` carrying the API's `code`, `action`, `retryAfter` and its localized message.
  When the body has no message, the message comes from the shared catalogue
  (`@al-ummah/shared-types` `api-error.ts`) in the caller's language.
- A few routes outside the contract are typed by hand in `EXTRA_OPERATIONS` (today only
  `GET /api/v1/me/features`).

```ts
import { createApiClient, isApiClientError } from '@al-ummah/api-client';

const api = createApiClient({
  baseUrl: 'https://videos.api.qa.alummahnow.net',
  token: () => session.accessToken(),
  locale: 'ar',
  client: 'aun-cli/0.1.0',
});
const { data } = await api.call('get_ChannelAccessList');
const pull = await api.call('post_UploadPullEndpoint', {
  channelId: data[0].id,
  body: { url: 'https://cdn.example.com/talk.mp4', title: 'Talk' },
});
```

The MCP server passes its `API_VIDEOS` service binding as `fetch`.

## When the contract changes

```bash
pnpm --filter @al-ummah/api-videos openapi:generate   # apps/api-videos/openapi/v1.json
pnpm --filter @al-ummah/api-client generate           # src/generated/operations.ts
pnpm --filter @al-ummah/api-client test
```

The generator is plain Node with no dependencies (`scripts/generate.mjs`; `--check` exits 1 when
the file is stale).
