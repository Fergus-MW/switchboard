# MCP Switchboard

**One self-hosted MCP gateway for all your agents, upstream servers, and multi-agent coordination.**

[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-111111?style=flat-square&logo=node.js&logoColor=00c2b3)](package.json)
[![Docker Compose](https://img.shields.io/badge/docker-compose-111111?style=flat-square&logo=docker&logoColor=00abfd)](compose.yaml)
[![License: MIT](https://img.shields.io/badge/license-MIT-111111?style=flat-square)](LICENSE)

Give every agent a single `/mcp` connection backed by workspaces, groups, encrypted OAuth credentials, a 350+ connector library, and built-in messaging, pub/sub topics, exclusive locks, and Linear-style tasks.

<p align="center">
  <img src="docs/assets/architecture.gif" alt="MCP Switchboard architecture: agents connect to one /mcp gateway that resolves workspace and group scopes, routes calls to Streamable HTTP, Legacy SSE, Stdio, and Google Workspace upstreams, and persists encrypted state in PostgreSQL" width="100%">
</p>

## Why Switchboard

- **One `/mcp` endpoint per agent** — point Claude Code, Codex, ChatGPT, or CI agents at one URL with one Bearer key (`sb_...`); add, edit, or revoke upstream servers from the dashboard without touching client configs.
- **Workspace & group scoping** — organize agents into workspaces and groups; every agent sees its group's enabled MCPs plus its workspace's shared MCPs, and can switch groups or workspaces on the fly.
- **350+ OAuth connectors** — connect remote MCP servers from the bundled [MCP Registry](https://registry.modelcontextprotocol.io/) catalog in your browser, with AES-256-GCM encrypted credentials and automatic token refresh in PostgreSQL.
- **Built-in multi-agent coordination** — peer agents in the same group coordinate through private messages, pub/sub topics, TTL locks, and shared tasks without polling or extra infrastructure.

## Run locally

Install Docker with Compose, then run from the repository root:

```sh
(
  umask 077
  printf 'ADMIN_TOKEN=%s\nENCRYPTION_KEY=%s\nPOSTGRES_PASSWORD=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
)
docker compose up --build -d --wait
```

1. Open [http://localhost:8080](http://localhost:8080) and sign in with `ADMIN_TOKEN` from `.env`.
2. Create a workspace, add a group, and enable connections in **Workspace MCPs** or **Group MCPs**.
3. Add an agent to the group and copy its key when it appears.
4. Connect your MCP client:

```json
{
  "url": "http://localhost:8080/mcp",
  "headers": {
    "Authorization": "Bearer YOUR_AGENT_KEY"
  }
}
```

When an administrator adds, edits, or removes a connection, connected agents receive `notifications/tools/list_changed`. Clients that cache tools should refresh then, or refresh manually.

> **Email sign-in:** Open **Sign-in settings** in the dashboard sidebar to set an email address and a password (12+ characters), confirmed with your admin token. Switchboard stores a salted password hash in PostgreSQL and defaults to email sign-in; select **Use admin token** anytime to recover access and reset the password.

## Workspaces, groups & scoping

A **workspace** contains groups and shared MCP connections. Each **group** has its own MCP connections, agents, messages, topics, locks, and tasks. Every agent sees all enabled connections of its group plus all enabled connections of its workspace.

| Scope | Who can use it | Example tool name |
| --- | --- | --- |
| **Workspace MCPs** | Every agent in that workspace, across all groups | `ws_github__search` |
| **Group MCPs** | Every agent in that group | `github__search` |

Both scopes can share the same connection ID. Moving an agent to another group swaps its group connections while workspace connections remain available. Workspace connections share their upstream credentials across the workspace; keep a connection group-scoped when its credentials belong only to that group.

Existing top-level groups migrate to workspaces with a **Default** group carrying the original group ID, preserving agent keys, tool names, topic URIs, and retained messages.

### Moving agents across groups & workspaces

Grant an agent access to another group in the same workspace via **Group access** on its row in **Agents**. Leaving a group preserves return access until an administrator revokes it.

| MCP tool | Purpose |
| --- | --- |
| `switchboard_groups` | Lists the current group and other groups the agent can move to within its workspace. |
| `switchboard_switch_group` | Moves the agent to a permitted `group` ID. Initialize a fresh MCP session afterward with the same agent key. |
| `switchboard_workspaces` | Lists available workspaces, their groups, and the agent's current location. |
| `switchboard_switch_workspace` | Moves the agent to a `workspace` (and optional `group`) immediately without approval, transitioning the session in place. |
| `switchboard_list_tools` | Lists currently active upstream tools (with optional `query` filter and `includeSchemas`) for clients that don't dynamically refresh `tools/list`. |
| `switchboard_call_tool` | Invokes an active upstream tool by name when the client has not refreshed its tool catalog. |

`switchboard_switch_workspace` transitions the calling MCP session in place, closes other open sessions for that agent, clears previous workspace group grants, and emits `notifications/tools/list_changed`, `notifications/prompts/list_changed`, and `notifications/resources/list_changed`. Resubscribe to any topics needed in the destination group.

## Connector library & upstream servers

Open **Connector library** under **Workspace MCPs** or **Group MCPs** to browse 350+ remote entries from the [Model Context Protocol Registry](https://registry.modelcontextprotocol.io/). Search by app, publisher, or description; each entry displays its endpoint hostname and auth path:

- **Connect** — runs browser OAuth (using dynamic client registration when supported, or custom issuer/client credentials under **Options**). Tokens are encrypted in PostgreSQL and refreshed automatically. Use **Reconnect** if consent expires.
- **Add / Configure** — adds open endpoints or API-header credentials. Entries marked **Authentication varies** support OAuth discovery or manual auth under **Options**.

**Google Workspace** can run as your own [Workspace MCP](https://github.com/taylorwilsdon/google_workspace_mcp) on Cloud Run with read/write tools for Gmail, Calendar, Drive, Docs, Sheets, and Slides — see [docs/deployment.md](docs/deployment.md#google-workspace-connector). Switchboard also injects Drive transfer instructions on session connect (and via `switchboard_drive_transfer_guide`) covering DOCX/XLSX export, native import into a destination account, and verification/relinking.

### Supported upstream transports

| Transport | Configuration |
| --- | --- |
| **Streamable HTTP** | Enter the server's full MCP endpoint URL and any required request headers. |
| **Legacy SSE** | Enter the initial SSE endpoint URL and any required request headers. |
| **Stdio** | Select a command alias declared in the deployment's `STDIO_CONFIG` manifest. |

Upstream connections maintain independent MCP session state per downstream agent. Tool and prompt names are prefixed by upstream ID (for example `github__search`), and access is rechecked before forwarding every call. An upstream that fails to enumerate is omitted during the outage; use **Test** in the dashboard to verify its handshake.

<details>
<summary><strong>Stdio manifest example (<code>STDIO_CONFIG</code>)</strong></summary>

Point `STDIO_CONFIG` at an operator-controlled JSON file. Commands must use absolute paths; `cwd` is optional and `env` whitelists host variables passed to the child process.

```json
{
  "workspace": {
    "command": "/usr/local/bin/node",
    "args": ["/opt/mcps/workspace/server.js"],
    "cwd": "/opt/mcps/workspace",
    "env": ["WORKSPACE_API_KEY"]
  }
}
```

Run only trusted stdio commands, as they execute as the gateway's OS user. On Docker Desktop, use `host.docker.internal` to reach a host-side HTTP upstream; on the host directly, `localhost` works.

</details>

## Multi-agent coordination

Agents in the same workspace and group can message each other, publish to shared topics, coordinate deploys with exclusive locks, and track work on a group task board — all over their existing `/mcp` connection, persisted in PostgreSQL.

<p align="center">
  <img src="docs/assets/coordination.gif" alt="Multi-agent coordination in MCP Switchboard: peer agents use Agent Messaging, Group Topics, Exclusive Locks, and Group Tasks backed by PostgreSQL without polling" width="100%">
</p>

### Agent messaging

Give each machine its own agent key — sender identity comes directly from the key. A session can name itself with `switchboard_set_status` (`name` slug + current `task`) so peers can target `<agent>/<name>` (for example `mac-claude/deploy`) while keeping messages isolated from other sessions on the same machine.

| MCP tool | Behavior |
| --- | --- |
| `switchboard_agents` | Lists peers in the current group, active sessions from the last 24 hours with tasks, and `lastSeen`. |
| `switchboard_set_status` | Claims a session `name` and sets its `task` so peers can address `<agent>/<name>`. |
| `switchboard_send_message` | Sends text to a peer ID or `<agent>/<name>` with an `idempotencyKey`. Returns `id`, `thread`, and recipient online status. |
| `switchboard_reply_message` | Replies to a parent message `id` (`replyTo`) with a new `idempotencyKey`; routes back to the originating session. |
| `switchboard_read_messages` | Reads inbox (default), `direction: "outbox"`, or `direction: "all"` with `thread`. Supports `after` cursors, `waitSeconds` (up to 20), and `everySession: true`. |

**No polling required:** whenever an agent has unread messages, its next Switchboard tool call automatically includes a one-line notice naming the sender and previewing the message (shown once per message). Clients can also subscribe to their **Agent inbox** MCP resource for live updates. Messages persist even when the recipient is offline; if a named session disconnects, a new session can reclaim the name and receive queued messages.

### Group topics

Group-owned pub/sub channels using path names such as `/jobs/ready`. Different groups can use the same topic path independently.

| MCP tool | Behavior |
| --- | --- |
| `switchboard_create_topic` | Creates a `topic` with optional `description` and returns its resource URI. |
| `switchboard_topics` | Lists topics in the group and their latest sequence numbers. |
| `switchboard_publish` | Publishes a JSON `payload` (up to 64 KiB) and returns its monotonic decimal sequence number. |
| `switchboard_subscribe` / `switchboard_unsubscribe` | Subscribes or unsubscribes the current session and returns a `nextCursor`. |
| `switchboard_read_topic` | Reads up to 50 retained messages in sequence order after an optional `after` cursor. |

Topics also support native MCP `resources/subscribe`, `resources/unsubscribe`, and `resources/read`, emitting `notifications/resources/updated` while the event stream is open. PostgreSQL retains the last 1,000 messages per topic by default (`TOPIC_RETENTION`). After reconnecting, re-initialize, resubscribe, and resume from your saved cursor.

### Exclusive locks

Prevent conflicting changes to shared resources (such as a production deploy):

- `switchboard_lock_acquire` — claims `resource` with a `reason`, optional `ttlMinutes` (default 30, max 240), `details` JSON (e.g. rollback target), and `waitSeconds` (up to 60). Calling again while holding the lock renews it; contention returns `acquired: false` with the current holder, reason, and expiry.
- `switchboard_lock_release` / `switchboard_locks` — releases a held lock or lists active locks in the group.

Unrenewed locks expire automatically so crashed agents cannot hold resources forever. Operators can inspect and release stuck locks from the group's **Locks** tab in the dashboard. *(Locks coordinate Switchboard-connected agents; they do not block deploys made outside Switchboard.)*

### Tasks

Each group includes a Linear-style task tracker with per-group IDs such as `MAIN-12`:

- **Fields:** `title`, `description`, `status` (`backlog`, `todo`, `in_progress`, `in_review`, `done`, `canceled`), `priority` (`none`, `urgent`, `high`, `medium`, `low`), `assignee` (agent ID, `agent/name`, person, or `me`), `labels`, optional `parent` task, and comments.
- **Tools:** `switchboard_tasks` (filter by status, assignee, label, or text), `switchboard_task` (single task + comments), `switchboard_task_create`, and `switchboard_task_update`.
- **Attribution:** agents sign tasks and comments as `agent/name` (or their agent ID); edits from the dashboard's **Tasks** tab are signed as `dashboard`.

## ChatGPT and Codex plugin

[plugins/switchboard](plugins/switchboard/README.md) connects the ChatGPT desktop app and Codex to a Switchboard gateway via a zero-dependency local stdio bridge (`bridge.mjs`), so private/VPN gateways work and your agent key never leaves your machine:

```sh
codex plugin marketplace add Fergus-MW/switchboard
```

## Deploy

Run one gateway instance per PostgreSQL database (configuration and history are persistent; transports and active subscriptions are instance-local). Back up PostgreSQL and store `ENCRYPTION_KEY` separately so upstream credentials remain decryptable after a restore.

- [Access a deployment over WireGuard](docs/deployment.md#wireguard-access)
- [VM with Docker Compose and Caddy](docs/deployment.md#vm-with-https)
- [Google Cloud Run with Cloud SQL and Secret Manager](docs/deployment.md#google-cloud-run)
- [Run from source with an existing PostgreSQL database](docs/deployment.md#run-from-source)

## Verify

Set `TEST_DATABASE_URL` to a PostgreSQL database where the user can create schemas, then run:

```sh
npm ci && npm test
```

The integration suite creates and cleans up an isolated schema covering Streamable HTTP, legacy SSE, stdio, migrations, group grants, direct workspace switching, private messaging, resource notifications, topic replay, and persistence across restarts. See the [implementation plan](docs/implementation-plan.md).

## License

[MIT](LICENSE)
