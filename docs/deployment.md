# Deployment

The dashboard and Streamable HTTP MCP endpoint share one origin. Set `PUBLIC_URL` to that exact origin, including a nondefault port when used. External origins require HTTPS by default. `/healthz` checks PostgreSQL connectivity and `/mcp` accepts agent credentials.

## WireGuard access

For clients on an encrypted WireGuard network, set `PUBLIC_URL` to the host’s WireGuard IP and port, such as `http://10.0.0.2:8080`, and set `ALLOW_PRIVATE_HTTP=true`. The setting accepts only literal RFC 1918 private IPv4 addresses. Keep the Compose app port on loopback and forward TCP from the WireGuard IP to that loopback port. Restrict the forwarding listener to the VPN peer subnet. The dashboard and MCP clients can then use the WireGuard address directly.

## Connector OAuth callbacks

An HTTPS dashboard uses its own `/oauth/callback` by default. A dashboard running on localhost also supports a loopback callback. If a provider requires registered client credentials, register the exact callback displayed under the connector’s **Options**.

For a dashboard reached by private HTTP over WireGuard, set `OAUTH_CALLBACK_ORIGIN=http://127.0.0.1:8765` in the gateway’s environment. On the computer running the browser, use the bundled callback relay with the WireGuard URL of your gateway.

```sh
SWITCHBOARD_URL=http://10.0.0.2:8080 \
OAUTH_CALLBACK_ORIGIN=http://127.0.0.1:8765 \
  node deploy/oauth-loopback.mjs
```

The relay listens on browser-side IPv4 loopback and forwards the OAuth callback over WireGuard. Providers that require a public HTTPS callback need an HTTPS dashboard origin with the matching redirect registered. OAuth sign-in attempts expire after ten minutes and are cleared when the gateway restarts.

The first authorization request to an idle connector can take longer while Cloud Run starts it. Switchboard allows up to 40 seconds for OAuth discovery and token exchange. The loopback relay allows 45 seconds for the callback, including token exchange.

## Google Workspace connector

The connector uses [Workspace MCP 2.10.0](https://github.com/taylorwilsdon/google_workspace_mcp/releases/tag/v2.10.0) with native OAuth 2.1, stateless Streamable HTTP, and an extended set of read and write tools for Gmail, Calendar, Drive, Docs, Sheets, and Slides. The [connector deployment script](../deploy/workspace-mcp/deploy.sh) needs `PROJECT` set to your Google Cloud project, and defaults to region `europe-west1` and service `google-workspace-mcp`.

1. Enable the Gmail, Drive, Calendar, Docs, Sheets, and Slides APIs in the project.
2. Configure the consent screen in Google Auth Platform and create a **Web application** OAuth client. Register `https://<service>-<project-number>.<region>.run.app/oauth2callback` as its authorized redirect. Add the accounts that will connect under **Audience → Test users** if the application uses an External audience in Testing. Google expires Testing refresh tokens for Workspace scopes after seven days.
3. Upload the downloaded Web application client JSON to Secret Manager as `workspace-mcp-google-oauth`. Keep the signing key in a separate secret named `workspace-mcp-token-key`. The runtime service account needs Secret Accessor on those two secrets and Storage Object User on the private, hierarchical-namespace bucket `<project>-workspace-mcp-oauth`. Keep the signing key stable to preserve the encrypted OAuth store across revisions.
4. Run `./deploy/workspace-mcp/deploy.sh` to publish the OAuth-enabled service. The optional `--stage` creates a new service with the MCP route disabled while the Google client is being set up. Use `GOOGLE_OAUTH_SECRET` and `SIGNING_SECRET` to pin different secret versions.
5. Add the service to `web/connectors.json` with id `io.github.taylorwilsdon/google-workspace-mcp`, alias `google-workspace`, auth `oauth` and its `/mcp` URL, so Switchboard gives it a longer cold-start timeout and reads the signed-in account from `list_calendars`. Rebuild, then open **Connector library**, find it, and select **Connect**. Complete the OAuth consent screens for the Google account that should serve that connection. The Cloud Run connector uses native client registration and restricts callbacks to the URLs configured by `SWITCHBOARD_REDIRECTS`. The default is `http://127.0.0.1:8765/oauth/callback`, for a dashboard on WireGuard using the callback relay.

Cloud Run retains the connector’s encrypted OAuth state in Cloud Storage. Switchboard stores the connector’s OAuth tokens in PostgreSQL. The runtime uses a dedicated service account for its own storage and Google uses the consenting account for Workspace calls. A group connection limits who can use the account’s tools. A workspace connection extends access to every agent in the workspace.

The connector scales automatically from zero to one instance with request-based billing. Startup CPU boost helps initialize the container on demand. Cloud Run checks startup readiness every two seconds during OAuth setup and every six seconds once OAuth is enabled, when readiness checks also verify the mounted OAuth store.

## Figma

Figma's hosted MCP (`mcp.figma.com`) answers client registration from Switchboard with 403 Forbidden. Instead, Compose runs [Framelink MCP for Figma](https://github.com/GLips/Figma-Context-MCP) next to the gateway. It reads files, frames and styles through the Figma REST API. It has no published port, only the gateway can reach it, and telemetry and image downloads are off. It holds no token: each connection sends its own.

1. Create a token in Figma under **Settings → Security → Personal access tokens** with read access to file content.
2. In the dashboard, open the group (or the workspace's MCPs, for every group), open the connector library, choose **Figma**, paste the token and enter the Figma account that owns it.

Agents using that connection read Figma as the token's owner.

## VM with HTTPS

1. Install Docker Engine and Compose on the VM. Clone this repository and create `.env` using the [local setup instructions](../README.md#run-locally).
2. Point a DNS name at the VM. Allow incoming TCP traffic on ports 80 and 443. Set `DOMAIN=mcp.example.com` and `PUBLIC_URL=https://mcp.example.com` in `.env`, using your hostname in both values.
3. Start the stack. Caddy obtains a certificate and proxies requests and MCP streams to the gateway. Compose binds the direct app port to loopback and keeps PostgreSQL on its internal network.

```sh
docker compose -f compose.yaml -f deploy/compose.vm.yaml up --build -d --wait
curl -fsS https://mcp.example.com/healthz
```

Use the same Compose files when updating the VM. Keep the Compose PostgreSQL volume and Caddy volumes across upgrades. To reach an upstream in another container on the same VM, connect both services to a shared Docker network and use the upstream’s service name.

## Google Cloud Run

The included [deployment script](../deploy/cloud-run.sh) builds the Dockerfile from source, attaches Cloud SQL, and injects pinned Secret Manager versions. It caps the service at one instance and a 60-minute request timeout. During restarts, request timeouts, and revision changes, reconnect and resume topic reads using their sequence cursors.

In your Google Cloud project:

1. Enable Cloud Run, Cloud Build, Artifact Registry, Cloud SQL Admin, and Secret Manager. The deploying identity needs permission to deploy from source and act as the runtime service account.
2. Create a Cloud SQL PostgreSQL instance and database, preferably in the Cloud Run region. Create a database user with permission to create tables and indexes in the chosen schema. Defaults are database and user `switchboard`.
3. Create three secrets and version them. Defaults are `switchboard-admin:1` for a random admin token of at least 32 characters, `switchboard-encryption:1` for a 64-character hex key, and `switchboard-db-password:1` for the database password. For the first two, `openssl rand -hex 32` generates a suitable value. When uploading from a file or stdin, avoid a trailing newline.
4. Create a runtime service account. Grant it `roles/cloudsql.client` on the Cloud SQL project and Secret Manager Secret Accessor on the three secrets. Keep the encryption key version stable across deploys.
5. Run the script from your checkout, with values for your project.

```sh
PROJECT=my-project \
REGION=europe-west1 \
CLOUD_SQL_INSTANCE=my-project:europe-west1:switchboard \
SERVICE_ACCOUNT=switchboard@my-project.iam.gserviceaccount.com \
  ./deploy/cloud-run.sh
```

The script defaults to the standard deterministic Cloud Run hostname for the service. Set `PUBLIC_URL` explicitly if you use another HTTPS origin. You can override `SERVICE`, `DB_NAME`, `DB_USER`, `ADMIN_SECRET`, `ENCRYPTION_SECRET`, and `DB_PASSWORD_SECRET`. Secret overrides use `name:version`.

The Cloud Run service uses public ingress and the application authenticates MCP requests and dashboard sessions. The deployment script uses `--allow-unauthenticated` so the same endpoint works for agents with application bearer credentials and for a browser loading the dashboard. Cloud SQL uses the Unix socket attached to the service. If your Cloud SQL instance or upstreams require private IP connectivity, configure Cloud Run VPC egress for the target network.

## Run from source

Use Node.js 24 or newer and an accessible PostgreSQL database. The app creates its schema at startup.

```sh
npm ci
npm run build
ADMIN_TOKEN='<generated admin token>' \
ENCRYPTION_KEY='<generated 64-character hex key>' \
DATABASE_URL='postgresql://user:password@localhost:5432/switchboard' \
  npm start
```

| Variable | Default or behavior |
| --- | --- |
| `ADMIN_TOKEN` | Required for dashboard setup, recovery, and token-based automation. Set the dashboard email and password in **Sign-in settings**. Browser sessions expire after eight hours. |
| `ENCRYPTION_KEY` | Required. AES-256-GCM key as 64 hex characters. |
| `DATABASE_URL` | PostgreSQL connection string. Individual `PGHOST`, `PGUSER`, `PGPASSWORD`, and `PGDATABASE` variables also work. |
| `PUBLIC_URL` | `http://localhost:8080` |
| `OAUTH_CALLBACK_ORIGIN` | Defaults to an HTTPS or loopback dashboard origin. Set a browser-side loopback origin for private HTTP over WireGuard. |
| `ALLOW_PRIVATE_HTTP` | Off by default. Set to `true` for a private IPv4 origin carried over an encrypted VPN. |
| `PORT` | `8080` inside the container. Set `APP_PORT` in Compose to change the host port and update `PUBLIC_URL` accordingly. |
| `STDIO_CONFIG` | Optional local path to a trusted command manifest. |
| `TOPIC_RETENTION` | `1000` messages per topic, configurable from 10 to 10,000. |
| `MAX_SESSIONS` | `100` concurrent MCP sessions per instance. |
| `SESSION_IDLE_SECONDS` | `7200` seconds before a session with no active HTTP requests is expired. |

The gateway administrator controls remote destinations and can grant groups access to shared upstream credentials. Keep that role with trusted operators. Rotate an individual agent key from the dashboard to revoke the previous key and close its sessions. Treat message payloads like application data and back up the database according to your deployment’s retention needs.
