# Reviewed implementation plan

## Build

1. Create a private GitHub repository and implement a single Streamable HTTP connection URL. Authenticate each agent with a separate bearer key and bind each MCP session to the credential that created it.
2. Store groups, upstreams, profiles, and agent assignments in PostgreSQL. Use the group as the routing boundary and the active profile to determine which upstream capabilities the agent can see and invoke.
3. Wrap Streamable HTTP, legacy SSE, and operator-configured stdio servers. Preserve tools, prompts, resources, templates, and supported subscriptions. Namespace upstream tool and prompt names and resource URIs.
4. Add a web console with side navigation, layered surfaces, and an accent palette. Manage upstreams, assemble profiles, issue agent credentials, switch active profiles, and inspect topic messages.
5. Provide ROS-style topic paths and group-scoped JSON publishing. Store a bounded sequence-ordered history and use MCP resources to notify live subscribers. Provide MCP tools for clients that need to read by cursor.
6. Ship a Docker image build, local Compose stack, HTTPS VM configuration, and Cloud Run deploy script. Exercise the gateway against real MCP clients and PostgreSQL before merging.

## Review

| Concern | Plan decision and acceptance check |
| --- | --- |
| An agent retains an old catalog after a profile switch. | Recheck membership on execution. Test switches initiated by MCP and the dashboard, stale calls, and refused profile IDs. |
| Sessions or upstream state cross agent boundaries. | Bind sessions to credentials and open upstream connections per MCP session. Test session replay with a different key and compare the fixture’s independent state across two agents. |
| Adding a broken server makes the combined catalog unavailable. | Load catalogs independently. Verify healthy HTTP, SSE, and stdio upstreams remain discoverable alongside a failing one. |
| Live delivery can disconnect or arrive out of order. | Deliver resource update notifications and read committed messages by sequence. Test bursts, retention gaps, and reading from a cursor after restart. |
| An agent changes profiles while sharing topic data. | Keep topics scoped to the agent’s group. Test that another group cannot list or read its topics or publish into them. |
| The deployment may replace a running instance. | Keep durable state in PostgreSQL and run with one active instance. Document how clients initialize and restore subscriptions after a restart. |
| Connection credentials need different lifecycles. | Encrypt upstream settings, issue agent keys once, and revoke old keys on rotation. Test that the old key and session fail and that stored headers are redacted. |
