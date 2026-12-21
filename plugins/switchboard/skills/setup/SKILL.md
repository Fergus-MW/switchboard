---
name: setup
description: Connect the Switchboard plugin to an MCP Switchboard gateway. Use right after installing, or when Switchboard tools fail with "not connected" or a rejected agent key.
---

1. Call `switchboard_setup`. It returns a link on this computer.
2. Give the user the link. They open it, enter the dashboard URL and an agent key (dashboard > group > Agents), and select Connect. Tell them never to paste the key into chat.
3. When they say it's done, list the Switchboard tools. If only `switchboard_setup` is still there, start a new chat.
