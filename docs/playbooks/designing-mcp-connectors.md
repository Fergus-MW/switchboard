# Designing MCP connectors

A connector is good when an agent can connect it once, find its tools, understand how to use them, and move real data through them without the user stepping in. Each section below comes from a problem a change in this repo had to fix.

## 1. Probe the live server before you add it

Don't add a catalog entry from a vendor's docs alone. Hit the endpoint and record what it actually does:

- Does an unauthenticated request return `401` with a `WWW-Authenticate` challenge?
- Where is the protected resource metadata (`/.well-known/oauth-protected-resource`), and which authorization server does it name?
- Does that server support dynamic client registration (DCR), PKCE `S256` and refresh tokens?
- Which token endpoint auth method does it accept? Slack only accepts `client_secret_post`.

Then run Switchboard's OAuth start against the live server with the real callback, and confirm it returns an authorize URL. Put the findings in the PR body.

Advertising DCR doesn't mean a server accepts you. Figma's registration endpoint returns `403` to every client it hasn't approved, so its library entry can't connect. The fix was to run a token-based server next to the gateway instead.

## 2. Write the catalog entry for the person connecting it

Entries live in `web/connectors.json` (`id`, `alias`, `title`, `description`, `url`, `transport`, `auth`, `headers`). Add asserts for the new entry in `test/catalog.test.mjs`.

- Make the `alias` short and stable. It becomes the tool prefix (`slack__send_message`), so renaming it later breaks agents that have cached the old names.
- The `description` must state any setup prerequisite. Slack's says you need your own Slack app and the issuer `https://mcp.slack.com`.

## 3. Without DCR, make the failure tell the user what to do

Some providers, Slack included, don't support DCR, so the user has to enter a registered client. The issuer must exactly match the authorization server the resource metadata names. `https://slack.com` fails where `https://mcp.slack.com` works.

When a connection can't start, show the specific cause and the fix, and log the underlying error. A generic "Could not start OAuth" with nothing in the logs cost a debugging session.

## 4. Ask for the least scope

Providers advertise broad scopes. If the connector should only read, set an explicit scope preset (`authorizationScope`), and reuse the same preset on reconnect so a refresh doesn't widen access. Tests should check that the preset wins over the advertised scopes.

## 5. Plan for cold starts

A Cloud Run connector that scales to zero took about 18 seconds to answer its first request. Every timeout along the path had to allow for that: OAuth discovery, initialize, tool listing, and the callback relay over WireGuard.

- Set a per-connector `startupTimeout` in `src/upstream.ts` rather than raising every timeout.
- Return an error that says it was a timeout and in which step.
- Scale-to-zero is cheap, but users feel it. Set `min-instances 1` if the connector is used interactively.

## 6. Keep tool names strict and stable

Some MCP hosts reject names with dots or more than 64 characters, after adding their own prefix. Switchboard advertises names matching `^[A-Za-z0-9_-]{1,48}$`, using `ws_` rather than `ws.`.

When a name format changes, keep accepting the old form on input for sessions that cached it. Advertise only the new form.

## 7. Ship instructions and make them reach the agent

Everything in `initialize` instructions costs tokens in every session, so keep it short. Say each thing once: don't repeat the connection name, its label and its provider on one line. Put long workflows behind a tool such as `switchboard_drive_transfer_guide` and leave a one-line pointer.

An MCP server's `instructions` are where you explain what tools alone can't: workflows, limits and gotchas. Switchboard forwards each upstream's instructions, capped at 8,000 characters and labelled with its tool prefix. It also returns them from `switchboard_list_tools` for clients that switch groups or workspaces mid-session.

- If you host the connector, set its instructions. The Workspace connector only sends them when `WORKSPACE_MCP_SERVER_INSTRUCTIONS` is set.
- Put multi-step workflows in the instructions, and also offer them as a tool for hosts that only surface tools (`switchboard_drive_transfer_guide`).

## 8. Never route file bytes through the model

Pasting file contents or base64 through the conversation is slow, costs tokens, and caps out at a few MB. Use one of these, in order of preference:

1. **A pre-authorised upload URL.** For example, Drive resumable sessions via `return_upload_url`. Any machine holding the file, such as a code sandbox or a browser, can PUT the bytes straight to it without credentials or network access to Switchboard. A 16 MB file uploads in about 3 seconds.
2. **`fileUrl`** pointing to an HTTPS URL the connector can fetch.
3. **A script** that calls the MCP endpoint with the agent's key and passes `base64_content` and `base64_sha256`.

A `file_path` refers to the connector's machine, not the agent's, so say so in the instructions. On hosted connectors, turn local file access off (`WORKSPACE_MCP_DISABLE_LOCAL_FILES=true`). That closes the file:// hole and enables the upload-URL route.

## 9. When you host the server yourself

Lessons from running Google Workspace MCP on Cloud Run:

- Pin the image version.
- Keep OAuth state on durable storage. The Workspace connector uses GCS with no metadata cache, so instances agree.
- Have a staging mode that starts and passes health checks before OAuth secrets exist.
- Make readiness probes reflect real readiness, for example that storage is mounted.
- Keep the deploy script as the source of truth for environment variables.

## 10. Make sessions survive upstream churn

Upstreams drop sessions, restart and scale to zero. A listing whose peer was dropped reconnects and retries once rather than silently returning nothing. After a connection edit or workspace switch, emit `list_changed` notifications. Keep `switchboard_list_tools` and `switchboard_call_tool` working for clients that cache the tool list at startup.

## 11. Say which account each connection acts as

Agents can't choose between two connections to the same service unless they know whose they are. Two "Google Workspace" connections, one for a personal account and one for a work account, sent an agent searching the wrong Drive.

Switchboard records the account once per connection, trying the cheapest source first:

1. `email`, `preferred_username` or `upn` in the ID token or JWT access token.
2. The issuer's OIDC `userinfo_endpoint`.
3. A per-connector probe in `accountProbes` (`src/gateway.ts`), for servers that name the account only in tool output. Google Workspace uses `list_calendars`. Atlassian records the site, because that is what tells two Atlassian connections apart.
4. Any argument-free "who am I" tool, such as `whoami`, `get_me` or `get_auth_user`. The first email in its output is used.

Agents get one line per connection, for example `- atlassian: acme.atlassian.net`, and are told to match the account the user means, or say none matches. If a new connector names the account none of these ways, add an `accountProbes` entry.

## 12. When a connection fails, tell the user exactly what to do

A missing connection with no explanation makes agents improvise. They search other accounts or tell the user to restart. Keep the reason and turn it into steps:

- Never replace a specific error with a generic one. Pass it through connect, retry backoff, `initialize`, `switchboard_list_tools` and direct tool calls.
- Write the fix as a path the user can follow: `dashboard > workspace "Acme" > Workspace MCPs > "Google Workspace" > Reconnect, sign in as you@acme.com`.

Expect sign-ins to expire. Google expires Testing-mode apps' tokens every 7 days.

## 13. Expect clients to leave without closing

Most MCP clients exit without deleting their session. At the session cap, Switchboard evicts the longest-idle session rather than refusing new ones. Every session also holds its upstream connections, so leaked sessions cost upstream capacity too.

## Checklist

- [ ] Probed the live endpoint for auth, DCR, PKCE and token auth method, and recorded the results in the PR
- [ ] Catalog entry with a short alias and any prerequisites in its description, plus a catalog test
- [ ] Ran OAuth start against the live server
- [ ] Least scope; preset reused on reconnect
- [ ] Timeouts cover the connector's cold start
- [ ] Tool names pass `^[A-Za-z0-9_-]{1,48}$`
- [ ] Instructions set and visible through `switchboard_list_tools`
- [ ] File transfer works without bytes passing through the model
- [ ] The signed-in account is recorded (check the dashboard shows it), or an `accountProbes` entry added
- [ ] A failed connection tells the agent which one, why, and the dashboard path to fix it
- [ ] Anything added to `initialize` instructions is one short line, or behind a tool
