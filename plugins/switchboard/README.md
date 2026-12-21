# Switchboard plugin for ChatGPT and Codex

Connects the ChatGPT desktop app, or Codex, to an MCP Switchboard gateway. You get the MCP servers the gateway holds for your workspace, and your group's tasks, locks, messages and topics.

ChatGPT's own connector form only accepts public HTTPS servers that sign in with OAuth. This plugin instead runs a small bridge (`bridge.mjs`, no dependencies) on your computer. The bridge reaches the gateway directly, so a gateway on a private network or VPN works, and it sends your agent key, which stays on your computer.

## Requirements

- The ChatGPT desktop app or Codex. Plugins that run on your computer are desktop-only.
- Node.js 18 or later on your `PATH`.
- A Switchboard agent key. In the dashboard, open a group, go to **Agents** and create one.

## Install

Add this repository as a plugin marketplace:

```sh
codex plugin marketplace add Fergus-MW/switchboard
```

Without the Codex CLI, create `~/.agents/plugins/marketplace.json` yourself:

```json
{
  "name": "switchboard",
  "interface": { "displayName": "MCP Switchboard" },
  "plugins": [
    {
      "name": "switchboard",
      "source": { "source": "git-subdir", "url": "https://github.com/Fergus-MW/switchboard.git", "path": "./plugins/switchboard", "ref": "main" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
      "category": "Productivity"
    }
  ]
}
```

Restart the ChatGPT desktop app. Open **Plugins**, choose the **MCP Switchboard** source and install **Switchboard**.

## Connect

Run the plugin's setup, or ask ChatGPT to "set up Switchboard". It gives you a link on your computer (`http://127.0.0.1:…`). Open it, enter the dashboard URL and your agent key, and select **Connect**. The bridge checks the key against the gateway, then saves both to `~/.config/mcp-switchboard/bridge.json` with mode 600.

To use another gateway or key, run setup again. If the gateway rejects the key, the plugin asks for a new one.

For scripts or managed machines, set `SWITCHBOARD_URL` and `SWITCHBOARD_KEY` in the environment instead, or point `SWITCHBOARD_CONFIG` at another file.

## How it works

The bridge speaks MCP over stdio to ChatGPT and Streamable HTTP to the gateway. It forwards every message unchanged and keeps the gateway's event stream open, so topic posts and tool list changes reach the chat. If the gateway restarts and forgets the session, the bridge opens a new one and resends the request.
