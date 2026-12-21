# Agents

MCP Switchboard is a gateway that puts many MCP servers behind one endpoint, with workspaces, groups, agent messaging and group topics. [README.md](README.md) covers how it works and [docs/deployment.md](docs/deployment.md) covers where it runs.

Before you change something, check the [playbooks](docs/playbooks/README.md). Each one records how a kind of change has been done in this repo and what went wrong along the way.

For connector work, use the `designing-mcp-connectors` skill in [.claude/skills](.claude/skills/designing-mcp-connectors/SKILL.md).

## Ground rules

- Build with `npm run build`. Run tests with `npm test`. The database tests need `TEST_DATABASE_URL`, so see [shipping changes](docs/playbooks/shipping-changes.md).
- Never print, commit or paste agent keys, admin tokens or OAuth secrets.
- Keep changes small and on a branch, one concern per PR.
