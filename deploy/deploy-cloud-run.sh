#!/usr/bin/env bash
# Build the Dockerfile with Cloud Build and run it on Google Cloud Run.
# Usage: deploy/deploy-cloud-run.sh <gcp-project-id> [region]
# Needs `gcloud auth login` once, and billing enabled on the project (the free tier still needs it).
set -euo pipefail

PROJECT="${1:?usage: deploy/deploy-cloud-run.sh <gcp-project-id> [region]}"
REGION="${2:-europe-west1}"
cd "$(dirname "$0")/.."

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  --project "$PROJECT"

# 2 vCPUs to match KOKORO_THREADS; one instance at most so it stays inside the free tier.
gcloud run deploy pdf-audiobook \
  --source . \
  --project "$PROJECT" \
  --region "$REGION" \
  --port 7860 \
  --cpu 2 --memory 2Gi --cpu-boost \
  --set-env-vars KOKORO_THREADS=2 \
  --min-instances 0 --max-instances 1 --concurrency 8 --timeout 120 \
  --allow-unauthenticated \
  --quiet
