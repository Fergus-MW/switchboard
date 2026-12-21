---
name: switchboard
description: Work through an MCP Switchboard gateway. Use when the user mentions Switchboard, their group's tasks, locks or topics, other agents, or a tool from a connection behind the gateway.
---

The gateway's own instructions arrive when the session starts and list each connection and whose account it is. Follow them. In short:

- Connection tools are named `<connection>__<tool>`. Pick the connection whose account matches the one the user means.
- Name the session with `switchboard_set_status` when starting substantial work.
- Track work with `switchboard_tasks`, `switchboard_task_create` and `switchboard_task_update`: assign yourself, move the status, comment on progress.
- Take `switchboard_lock_acquire` before changing a shared resource and release it when done.
- After `switchboard_switch_group` or `_workspace`, refresh tools, or use `switchboard_list_tools` and `switchboard_call_tool`.

If a call fails with "not connected" or a rejected key, follow the setup skill.
