#!/usr/bin/env bash
set -euo pipefail

: "${PROJECT:?Set PROJECT to your Google Cloud project ID}"
: "${REGION:?Set REGION to the Cloud Run region}"
: "${CLOUD_SQL_INSTANCE:?Set CLOUD_SQL_INSTANCE to project:region:instance}"
: "${SERVICE_ACCOUNT:?Set SERVICE_ACCOUNT to the Cloud Run service account email}"

service="${SERVICE:-mcp-switchboard}"
database="${DB_NAME:-switchboard}"
database_user="${DB_USER:-switchboard}"
admin_secret="${ADMIN_SECRET:-switchboard-admin:1}"
encryption_secret="${ENCRYPTION_SECRET:-switchboard-encryption:1}"
database_secret="${DB_PASSWORD_SECRET:-switchboard-db-password:1}"

if [[ -z "${PUBLIC_URL:-}" ]]; then
  project_number="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
  host_label="${service}-${project_number}"
  if (( ${#host_label} > 63 )); then
    echo 'Set PUBLIC_URL to the HTTPS origin for this service.' >&2
    exit 1
  fi
  PUBLIC_URL="https://${host_label}.${REGION}.run.app"
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
gcloud run deploy "$service" \
  --source=. --project="$PROJECT" --region="$REGION" \
  --service-account="$SERVICE_ACCOUNT" \
  --add-cloudsql-instances="$CLOUD_SQL_INSTANCE" \
  --set-env-vars="PUBLIC_URL=${PUBLIC_URL},PGHOST=/cloudsql/${CLOUD_SQL_INSTANCE},PGDATABASE=${database},PGUSER=${database_user}" \
  --set-secrets="ADMIN_TOKEN=${admin_secret},ENCRYPTION_KEY=${encryption_secret},PGPASSWORD=${database_secret}" \
  --execution-environment=gen2 --timeout=3600 --min=0 --max=1 --concurrency=160 \
  --allow-unauthenticated

echo "Dashboard: ${PUBLIC_URL}"
echo "MCP endpoint: ${PUBLIC_URL}/mcp"
