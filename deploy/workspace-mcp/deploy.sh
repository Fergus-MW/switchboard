#!/usr/bin/env bash
set -euo pipefail

project=${PROJECT:?Set PROJECT to your Google Cloud project}
region=${REGION:-europe-west1}
service=${SERVICE:-google-workspace-mcp}
bucket=${OAUTH_BUCKET:-${project}-workspace-mcp-oauth}
runtime=${SERVICE_ACCOUNT:-workspace-mcp@${project}.iam.gserviceaccount.com}
oauth_secret=${GOOGLE_OAUTH_SECRET:-workspace-mcp-google-oauth:1}
signing_secret=${SIGNING_SECRET:-workspace-mcp-token-key:1}
switchboard_redirects=${SWITCHBOARD_REDIRECTS:-http://127.0.0.1:8765/oauth/callback}
pending=false
probe='httpGet.path=/health/ready,periodSeconds=6,timeoutSeconds=6,failureThreshold=14'

project_number=$(gcloud projects describe "$project" --format='value(projectNumber)')
origin="https://${service}-${project_number}.${region}.run.app"
if [[ ${1:-} = --stage ]]; then
  if gcloud run services describe "$service" --project "$project" --region "$region" >/dev/null 2>&1; then
    printf '%s\n' 'The service already exists. Supply the OAuth secret and deploy without --stage.' >&2
    exit 1
  fi
  pending=true
  probe='httpGet.path=/health,periodSeconds=2,timeoutSeconds=2,failureThreshold=40'
  secrets="FASTMCP_SERVER_AUTH_GOOGLE_JWT_SIGNING_KEY=$signing_secret"
elif [[ $# = 0 ]]; then
  secrets="/var/workspace-mcp/secrets/google-client.json=$oauth_secret,FASTMCP_SERVER_AUTH_GOOGLE_JWT_SIGNING_KEY=$signing_secret"
else
  printf '%s\n' 'Usage: deploy.sh [--stage]' >&2
  exit 2
fi

gcloud run deploy "$service" \
  --project "$project" --region "$region" --execution-environment gen2 \
  --source "$(cd "$(dirname "$0")" && pwd)" --service-account "$runtime" \
  --ingress all --no-invoker-iam-check --scaling auto --min 0 --min-instances 0 --max 1 \
  --cpu-boost --cpu-throttling --concurrency 8 --memory 1Gi \
  --set-env-vars "^|^WORKSPACE_EXTERNAL_URL=$origin|WORKSPACE_MCP_ALLOWED_HOSTS=${origin#https://}|GOOGLE_OAUTH_REDIRECT_URI=$origin/oauth2callback|WORKSPACE_MCP_ALLOWED_CLIENT_REDIRECT_URIS=$switchboard_redirects|GOOGLE_CLIENT_SECRET_PATH=/var/workspace-mcp/secrets/google-client.json|WORKSPACE_MCP_READINESS_TIMEOUT_SECONDS=5|WORKSPACE_MCP_DISABLE_LOCAL_FILES=true|WORKSPACE_SETUP_PENDING=$pending" \
  --set-secrets "$secrets" \
  --add-volume "name=oauth,type=cloud-storage,bucket=$bucket,mount-options=uid=1000;gid=1000;file-mode=0600;dir-mode=0700;metadata-cache-ttl-secs=0" \
  --add-volume-mount 'volume=oauth,mount-path=/var/workspace-mcp/oauth' \
  --startup-probe "$probe" \
  --quiet
