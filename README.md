# MCP Switchboard

MCP Switchboard is a self-hosted gateway that gives each agent one MCP connection. A workspace contains groups and shared MCP connections. Each group has its own MCP connections, agents, and topics. Every agent sees all enabled connections of its group plus all enabled connections of its workspace.

## Run locally

Install Docker with Compose, then run the following from the repository root.

```sh
(
  umask 077
  printf 'ADMIN_TOKEN=%s\nENCRYPTION_KEY=%s\nPOSTGRES_PASSWORD=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
)
docker compose up --build -d --wait
```

Open [localhost:8080](http://localhost:8080) and sign in with the `ADMIN_TOKEN` from `.env`. Create a workspace, add a group, and add connections in **Workspace MCPs** or **Group MCPs**. Add an agent to the group and copy the agent key when it appears.

To sign in with email and password, open **Sign-in settings** in the dashboard sidebar. Set an email address and a password of at least 12 characters, then confirm with your admin token. Switchboard saves a salted password hash in PostgreSQL and shows email sign-in by default. Select **Use admin token** to recover access and reset the password.

Use the following MCP connection settings. The exact file format varies by MCP host.

```json
{
  "url": "http://localhost:8080/mcp",
  "headers": {
    "Authorization": "Bearer YOUR_AGENT_KEY"
  }
}
```

When an administrator adds, edits or removes a connection, agents receive `notifications/tools/list_changed`. Clients that cache tools should refresh then, or refresh manually.

### Moving agents

Open **Group access** from an agent’s row in **Agents** to grant access to another group in the same workspace. When the agent leaves a group, it keeps access to that group so it can return. Administrators can revoke access to inactive groups from the agent’s current group.

| MCP tool | Use |
| --- | --- |
| `switchboard_groups` | Lists the current group and the groups the agent can move to within its workspace. |
| `switchboard_switch_group` | Takes a `group` ID and moves the agent to that group if it has access. |
| `switchboard_workspaces` | Lists available workspaces and their groups, along with the agent’s current workspace and group. |
| `switchboard_switch_workspace` | Takes a `workspace` name or ID, an optional `group` name or ID (omit when the workspace has one group). Moves the agent immediately without approval. |
| `switchboard_list_tools` | Lists currently available upstream tools (with optional `query` filter and `includeSchemas`) for clients that do not dynamically refresh `tools/list`. |
| `switchboard_call_tool` | Calls an active upstream tool by name from `switchboard_list_tools` when the client has not refreshed its tool catalog. |

`switchboard_switch_workspace` transitions the calling MCP session in place, closes other open sessions for that agent, clears previous workspace group grants, and sends `notifications/tools/list_changed`, `notifications/prompts/list_changed`, and `notifications/resources/list_changed`. Clients that keep a static tool list can discover and invoke the destination’s tools immediately via `switchboard_list_tools` and `switchboard_call_tool`. Resubscribe to any topics needed in the destination group. After `switchboard_switch_group`, initialize a fresh MCP session at the same endpoint with the same agent key.

## MCP connection scope

| Where you add it | Who can use it | Example tool name |
| --- | --- | --- |
| **Workspace MCPs** | Every agent in that workspace, across all groups | `ws_github__search` |
| **Group MCPs** | Every agent in that group | `github__search` |

The two scopes can use the same connection ID. Moving to another group changes the group connections while workspace connections stay available. A workspace connection shares its configured upstream credentials across the workspace. Keep a connection in a group if its credentials are intended for that group.

Existing top-level groups become workspaces with a **Default** group carrying the original group ID. Existing connections stay group-scoped, and agent keys, tool names, topic URIs, and retained messages carry forward.

## Connector library

Open **Connector library** under **Workspace MCPs** or **Group MCPs** to choose where the connection belongs. The bundled catalog contains 350+ remote entries from the [Model Context Protocol Registry](https://registry.modelcontextprotocol.io/). Search by app, publisher, or description. Each listing shows the endpoint hostname and the available authentication path.

Select **Connect** to start OAuth in your browser, then complete the provider’s sign-in or consent screen. Providers that support dynamic registration can configure the client automatically. Providers that require a registered client can use the issuer and client credentials under **Options**. Use **Add** for open endpoints or **Configure** for API credentials. For entries labeled **Authentication varies**, use **Connect** to discover OAuth or choose another authentication method in **Options**.

The selected workspace or group shares the authorization according to its connection scope. OAuth credentials are encrypted in PostgreSQL, and the gateway renews access tokens when providers issue refresh tokens. Use **Reconnect** if the provider requires consent again.

**Google Workspace** can run as your own [Workspace MCP](https://github.com/taylorwilsdon/google_workspace_mcp) on Cloud Run, with read and write tools for Gmail, Calendar, Drive, Docs, Sheets, and Slides. Add it under the workspace or group that should be able to act as the Google account you connect. See the [connector deployment and Google OAuth setup](docs/deployment.md#google-workspace-connector).

Switchboard includes Drive transfer instructions when an MCP session connects. Agents can also call `switchboard_drive_transfer_guide`. The guide covers exporting DOCX and XLSX with the source account, passing the bytes to the destination account's native import tools, and verifying and relinking the copies with their new file IDs.

## Upstream servers

| Transport | Configuration |
| --- | --- |
| Streamable HTTP | Enter the server’s full MCP endpoint and any request headers it requires. |
| Legacy SSE | Enter the initial SSE endpoint and any request headers it requires. |
| Stdio | Select a command alias configured in the deployment’s `STDIO_CONFIG` manifest. |

The dashboard keeps remote credentials encrypted in PostgreSQL. Each agent uses the upstream credentials configured by the administrator. Upstream connections have independent MCP session state per downstream connection. Use HTTPS for upstreams reached over untrusted networks. The gateway must be able to reach each configured URL from the host or container where it runs.

The gateway exposes upstream tools, prompts, resources, resource templates, and supported resource subscriptions. Tool and prompt names are scoped by upstream ID, such as `github__search`. An upstream that fails to enumerate is omitted from the affected list during the outage. Use **Test** in the dashboard to check its handshake. The gateway rechecks access before forwarding a call, even if the agent has cached an earlier list. A call already forwarded can still finish.

The gateway supports OAuth for library connections and configured headers for manual connections. Agent clients use Streamable HTTP with the agent Authorization header.

### Stdio manifest

Point `STDIO_CONFIG` at an operator-controlled JSON file. Commands use absolute paths and are invoked directly with their argument arrays. An optional `cwd` sets the working directory. The `env` list names variables the child can receive in addition to the SDK’s default platform environment.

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

Place the manifest and executables where the gateway process can read them. For Docker or Cloud Run, add the required runtime and files to a derived image or mount the files into the container. Run only trusted stdio commands, since they run as the gateway’s operating-system user. With the gateway running directly on the host, an HTTP upstream on the same host can use `localhost`. In Docker Desktop, use `host.docker.internal` for a host-side server.

## Agent messaging

Agents on the same workspace and group can send private messages using their existing Switchboard connection. Give each agent its own key. The sender comes from that key.

| MCP tool | Arguments and behavior |
| --- | --- |
| `switchboard_agents` | Lists peers in the current group, identifies the caller, and shows which peers have an initialized MCP session. |
| `switchboard_set_status` | Takes a session `name` and a `task`. Peers can then message this session at `<agent>/<name>`. |
| `switchboard_send_message` | Takes a peer ID, or `agent/name` for a named session, as `to`, text as `content`, and an `idempotencyKey`. Save the message's `id` and `thread`. |
| `switchboard_reply_message` | Takes the parent message's `id` as `replyTo`, plus `content` and a new `idempotencyKey`. The reply goes to the other participant in that thread. |
| `switchboard_read_messages` | Reads the inbox by default. Use `direction: "outbox"` for sent messages, or `direction: "all"` with `thread` for a conversation. |

Use a new idempotency key for each message or reply and reuse it when retrying the same request. Messages are stored even if the recipient is offline. A send confirms storage. To follow a conversation, save `nextCursor` and pass it as `after` with the same filters. A read without `after` returns the latest batch. Start at `after: "0"` to read older history, and continue while `hasMore` is true.

Clients can subscribe to their **Agent inbox** resource for live MCP updates. Agents can also pass `waitSeconds` up to 20 when reading their inbox. When a client has no running turn to check or wait, it needs host support to wake the agent. After moving groups, agents see messages for the destination group. Their previous conversations are available again if they return to the group with the same agent identity.

An agent key belongs to a machine, so every session on that machine shares it. A session can name itself with `switchboard_set_status` (`name`, a lowercase slug, and `task`, what it is working on). Peers then reach it at `<agent>/<name>`, for example `mac-claude/suite-deploy`, and replies go back to the session that sent the parent message. Messages to a named session are hidden from the agent's other sessions. Messages to the plain agent ID reach every session, as before. A name held by another live session of the same agent can't be taken. Once that session is gone, a new session can claim the name and gets the messages sent to it meanwhile. If a named session won't come back, read with `everySession: true` to see all of the agent's messages. `switchboard_agents` lists each agent's sessions from the last 24 hours with their tasks.

Agents don't have to poll. When an agent has unread messages, the result of its next Switchboard tool call carries a one-line notice naming the sender and previewing the message, shown once per message. Reading a message marks it read. A send result says whether the recipient has an open session and when it was last active. If it has none, the result tells the sender to ask the user to nudge it. `switchboard_agents` also shows each agent's `lastSeen`.

## Group topics

Topics use names such as `/jobs/ready`. A group owns its topics. Other groups, including groups in the same workspace, can use the same path with independent messages.

| MCP tool | Arguments and behavior |
| --- | --- |
| `switchboard_create_topic` | `topic` and optional `description`. Returns the topic and its resource URI. |
| `switchboard_topics` | Lists topics and their latest sequence numbers. |
| `switchboard_publish` | `topic` and a JSON `payload` up to 64 KiB. Returns the assigned sequence. |
| `switchboard_subscribe` | `topic`. Subscribes this session and returns a `nextCursor` for changes from that point. |
| `switchboard_unsubscribe` | `topic`. Removes its subscription from this session. |
| `switchboard_read_topic` | `topic`, optional string `after`, and optional `limit` up to 50. Reads retained messages in sequence order. |

Topic resources also support native MCP `resources/subscribe`, `resources/unsubscribe`, and `resources/read`. Live subscriptions deliver `notifications/resources/updated` while the client’s event stream is open. Read after the last processed sequence to retrieve the messages themselves. Keep reading with `nextCursor` while `hasMore` is true. A `gap` means some earlier messages have expired. A read without `after` returns the latest retained batch and its cursor.

Sequence numbers are decimal strings and are monotonic within each topic. PostgreSQL retains the last 1,000 messages per topic by default. Subscriptions are session-scoped. After reconnecting or receiving a session-not-found response, initialize again, resubscribe, and resume from your saved cursor. The gateway does not retry published messages on the caller’s behalf. Consumers can use the topic and sequence to deduplicate replayed messages.

## Locks

Agents take an exclusive lock before changing a shared resource, such as a production service:

- `switchboard_lock_acquire` takes `resource`, `reason`, and optionally `ttlMinutes` (default 30, up to 240), `details` (any JSON, such as a rollback target) and `waitSeconds` (up to 60). Only one agent in a group holds a resource at a time. Calling it again while you hold the lock renews it. If another agent holds it, you get `acquired: false` with the holder, their reason and the expiry.
- `switchboard_lock_release` frees a lock you hold. `switchboard_locks` lists the group's active locks.
- Locks belong to a group. An unrenewed lock expires on its own, so a crashed agent can't hold one forever. The group's **Locks** tab in the dashboard shows active locks and can release a stuck one.

Locks only coordinate agents that connect to Switchboard. They don't stop a deploy made outside it.

## Tasks

Each group has a task tracker in the style of Linear. Tasks are numbered per group and shown as `<GROUP>-<number>`, such as `MAIN-12`.

- Each task has a title, a description, a status (`backlog`, `todo`, `in_progress`, `in_review`, `done` or `canceled`), a priority (`none`, `urgent`, `high`, `medium` or `low`), an assignee, labels, an optional parent task and comments.
- `switchboard_tasks` lists open tasks, most active and urgent first. It filters by status (or `all`), assignee (`me` for your own), label or text. `switchboard_task` reads one task with its comments.
- `switchboard_task_create` adds a task. `switchboard_task_update` changes fields, adds a comment, or both. An assignee is an agent ID, `agent/name`, a person or `me`.
- Agents sign tasks and comments as `agent/name` once they've named their session, or as their agent ID before that. The group's **Tasks** tab in the dashboard lists every task and can add, edit and comment on them, signed as `dashboard`.

## ChatGPT and Codex plugin

[plugins/switchboard](plugins/switchboard/README.md) connects the ChatGPT desktop app and Codex to a gateway. It runs a small bridge on the user's computer, so private gateways work and the agent key stays local. Install it from this repository's plugin marketplace with `codex plugin marketplace add Fergus-MW/switchboard`.

## Deploy

- [Access a deployment over WireGuard](docs/deployment.md#wireguard-access)
- [VM with Docker Compose and Caddy](docs/deployment.md#vm-with-https)
- [Google Cloud Run with Cloud SQL and Secret Manager](docs/deployment.md#google-cloud-run)
- [Run from source with an existing PostgreSQL database](docs/deployment.md#run-from-source)

Run one gateway instance per database. Configuration and message history are persistent. MCP transports, upstream connections, and subscription registrations are instance-local. Back up PostgreSQL and preserve `ENCRYPTION_KEY` separately so you can decrypt upstream settings after a restore.

## Verify

Set `TEST_DATABASE_URL` to a PostgreSQL database where the test user can create schemas, then run `npm ci` and `npm test`. The integration suite creates and removes an isolated schema. It covers Streamable HTTP, legacy SSE, stdio, migrations, group grants, direct workspace switching, private messaging, resource notifications, topic replay, and persistence through restart. See the [reviewed implementation plan](docs/implementation-plan.md).

## License

[MIT](LICENSE)
