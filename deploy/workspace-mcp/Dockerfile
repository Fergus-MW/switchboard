FROM ghcr.io/taylorwilsdon/google_workspace_mcp:2.10.0@sha256:aef7a57bf73509567ed9c6a95fb442e0dd7af4fb31621a7c3463eb534874317c

ENV WORKSPACE_MCP_HOST=0.0.0.0 \
    MCP_ENABLE_OAUTH21=true \
    WORKSPACE_MCP_STATELESS_HTTP=true \
    WORKSPACE_MCP_OAUTH_PROXY_STORAGE_BACKEND=disk \
    WORKSPACE_MCP_OAUTH_PROXY_DISK_DIRECTORY=/var/workspace-mcp/oauth \
    WORKSPACE_MCP_OAUTH_PROXY_GOOGLE_PROMPT="select_account consent" \
    WORKSPACE_MCP_BRAND_NAME="Google Workspace"

COPY start.py /opt/workspace-mcp/start.py
ENTRYPOINT ["/app/.venv/bin/python", "/opt/workspace-mcp/start.py"]
CMD ["--transport", "streamable-http", "--tool-tier", "extended", "--tools", "gmail", "drive", "calendar", "docs", "sheets", "slides"]
