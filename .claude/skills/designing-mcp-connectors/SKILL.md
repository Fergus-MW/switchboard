---
name: designing-mcp-connectors
description: Add, host or fix an MCP connector in MCP Switchboard. Use when adding a connector to the library (web/connectors.json), connecting a new MCP server, hosting one next to the gateway, or changing how Switchboard talks to upstreams, including OAuth, timeouts, tool names, instructions, file transfer, account detection and offline messages.
---

# Designing MCP connectors

Follow these steps in order. [docs/playbooks/designing-mcp-connectors.md](../../../docs/playbooks/designing-mcp-connectors.md) has the reasons behind each one. Read it before changing gateway behaviour.

## 1. Probe the live server

Before writing anything, check:

```sh
curl -si -X POST <url> -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{}' | grep -iE '^HTTP|www-auth'
curl -s <origin>/.well-known/oauth-protected-resource      # authorization_servers
curl -s <issuer>/.well-known/oauth-authorization-server     # registration_endpoint, PKCE, auth methods
```

If it advertises DCR, send a test registration with the loopback redirect. A `403` means only approved clients can connect, as with Figma: use a token-based server instead. With no DCR, the user needs their own OAuth app, as with Slack, and the description must say so.

## 2. Add the catalog entry

- Add it to `web/connectors.json` with a short, stable `alias`, which becomes the tool prefix. Put any setup the user needs first in `description`.
- Assert the entry in `test/catalog.test.mjs`.
- Run Switchboard's OAuth start against the live server and confirm it returns an authorize URL.

## 3. Check the connection works for agents

- **Cold starts:** a slow first response needs a per-connector `startupTimeout` in `src/upstream.ts`.
- **Tool names:** must match `^[A-Za-z0-9_-]{1,48}$` once prefixed.
- **Instructions:** the server's instructions arrive in `initialize`. If you host it, set them.
- **Files:** they move by upload URL, `fileUrl` or a script, never through the model.
- **Account:** it shows in the dashboard as "Signed in as …". If not, add an `accountProbes` entry in `src/gateway.ts`: a tool that names the account, and a regex for it.

## 4. Keep agent-facing text short

Everything in `initialize` costs tokens every session:

- Give one line per fact.
- Don't repeat a name, label and provider.
- Put long workflows behind a tool and add a pointer.
- Failure messages name the connection, the reason and the dashboard path to fix it.

## 5. Ship

Follow [docs/playbooks/shipping-changes.md](../../../docs/playbooks/shipping-changes.md): run the full test suite against a throwaway Postgres, write a PR body saying what you checked live, deploy, and confirm on the live gateway.
