# Read-only API and MCP

## MCP login

Add the public OpenReply endpoint `https://YOUR-DOMAIN/api/mcp` as a Streamable HTTP server and choose OAuth. The client discovers the authorization server, registers its callback, and opens a browser. Sign in with your existing OpenReply account, review the client and workspace, and approve campaign read access. Each connection belongs to that user and workspace. Members can disconnect their apps from **API & MCP → Your connected apps**.

For the local Codex CLI, replace any previous bearer-token configuration for the same server name:

```sh
# Only if you already registered OpenReply with a service key
codex mcp remove openreply

codex mcp add openreply --url http://localhost:3000/api/mcp
codex mcp login openreply
```

Use the public HTTPS URL for a hosted client. Set `NEXTAUTH_URL` to the canonical OpenReply origin. Apply `npm run db:migrate` and regenerate the Prisma client with `npm run db:generate` before starting the new web build. Redis provides request rate limiting.

The server supports public clients using dynamic registration, authorization code with S256 PKCE and a resource indicator for the MCP endpoint. Access tokens expire after one hour. Clients registered for refresh tokens can renew access automatically within the grant’s 30-day lifetime. Refresh tokens rotate on use. Disconnecting a grant or removing the workspace membership ends access.

Tools (all read-only; scope `campaigns:read`):

- `list_campaigns`: up to 100 compact campaign summaries, newest first.
- `get_campaign` with `{ "id": "..." }`: settings, ordered `trackedLinks`, and
  `trackedDestinationUrl`, `secondaryDestinationUrl`, `secondaryButtonLabel`.
  Missing links are `[]` / `null`. Link order matches the existing DM worker.
- `get_campaign_stats` with `{ "id": "..." }`: aggregate send outcomes and raw
  link requests. These are **not** unique recipients or CRM conversions.

Example safe verification: ask your client to list campaigns, then read one
campaign's destination URLs without changing anything. There are no mutation,
activation, publish, account-token or messaging tools in this contribution.

## REST

Workspace owners and admins can create keys at **API & MCP** (`/integrations`).
The UI offers 30, 60 or 90 days (default: 30). The API accepts whole days from
1 to 90. Existing keys are never extended. Copy the token at creation; only its
SHA-256 hash is stored. Revocation takes effect on subsequent authenticated requests.
Use HTTPS and never put a token in a URL, source control, screenshots or prompts.
Keys belong to the workspace, not their creator, and remain valid until expiry,
revocation or workspace deletion. Review keys when team members leave.

Use the workspace service key as an Authorization Bearer header with these REST endpoints:

```text
GET /api/v1/campaigns
GET /api/v1/campaigns?id=<campaign-id>
GET /api/v1/campaigns?id=<campaign-id>&stats=1
```

Responses use `{ "data": ... }`. Lists are capped at 100; pagination is not yet
provided. Detail responses use an explicit safe projection: no provider tokens,
report-share secrets, recipient logs or account relations. A campaign outside
the key's workspace returns 404. Invalid/expired/revoked keys return 401, missing
scope returns 403, rate limits return 429. Results are `Cache-Control: no-store`.

Admin key management uses session authentication at `/api/integrations/keys`:
GET lists metadata (never hashes/tokens), POST creates a key, DELETE with `?id=`
revokes it. A supplied Origin must match `NEXTAUTH_URL` (or the request origin).
JSON request bodies are bounded to 64 KiB including streamed/chunked requests.

## Verification

`npm test` includes mocked authentication/route tests. Set `TEST_DATABASE_URL`
to a disposable local PostgreSQL database to also exercise full migrations,
workspace isolation, deterministic link ordering and fixed key expiration.
The DB suites create and remove their own schemas.

For actual HTTP verification, migrate a **disposable local** database, start
the web app with that `DATABASE_URL`, local `REDIS_URL` and loopback
`NEXTAUTH_URL`, then run:

```sh
TEST_BASE_URL=http://127.0.0.1:3317 \
TEST_DATABASE_URL=postgresql://postgres:local-test@127.0.0.1:54456/postgres \
npx tsx scripts/verify-readonly-integrations.ts
```

The script refuses non-loopback URLs, creates dummy fixtures and keys, and
removes its test user/workspace in `finally`. It must never run against a real
deployment, including one tunneled through localhost. No Meta messages are sent.
