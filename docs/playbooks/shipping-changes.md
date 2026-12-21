# Shipping changes

## Test

Three tests in `npm test` need PostgreSQL and fail without `TEST_DATABASE_URL`. Run the full suite against a throwaway database:

```sh
D=$(mktemp -d) P=/opt/homebrew/opt/postgresql@16/bin
$P/initdb -D $D -U postgres -A trust >/dev/null
$P/pg_ctl -D $D -o "-p 55433 -k $D" -l $D/log start
$P/createdb -h localhost -p 55433 -U postgres sbtest
TEST_DATABASE_URL=postgres://postgres@localhost:55433/sbtest npm test
$P/pg_ctl -D $D stop; rm -rf $D
```

Run `git diff --check`, and `node --check web/app.js` if you changed the dashboard.

## Open the PR

- Write the title as an outcome, for example "Forward upstream server instructions to agents".
- In the body, describe the problem as it was seen. Next, say what changed. Last, say what you checked and how. Name live checks explicitly, for example "ran OAuth start against the live server" or "uploaded a 16 MB file through the live connector".

## Deploy

On a Docker Compose host, pull, rebuild only the app and wait for it to be healthy:

```sh
git pull --ff-only && docker compose build app \
  && docker compose up -d --no-build --no-deps --wait app \
  && curl -fsS http://localhost:8080/healthz
```

The Google Workspace connector runs separately on Cloud Run. To deploy it, see [docs/deployment.md](../deployment.md) and `deploy/workspace-mcp/deploy.sh`. To change only an environment variable, use `gcloud run services update --update-env-vars`, and make the same change in `deploy.sh` so the next full deploy keeps it.
