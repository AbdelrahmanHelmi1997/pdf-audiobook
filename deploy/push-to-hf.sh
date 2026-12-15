#!/usr/bin/env bash
# Upload the app to a Hugging Face Space (Docker SDK), which then builds and runs it.
# Usage: deploy/push-to-hf.sh <hf-username>/<space-name>
# Needs `uv` and a Hugging Face login with write access (run `uvx --from huggingface_hub hf auth login` once).
set -euo pipefail

SPACE="${1:?usage: deploy/push-to-hf.sh <hf-username>/<space-name>}"
cd "$(dirname "$0")/.."

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# Exactly the files the Space needs, with the Space's own README (it holds the Space settings).
mkdir -p "$STAGE/server"
cp -R index.html css js Dockerfile .dockerignore "$STAGE/"
cp server/app.py server/requirements.txt "$STAGE/server/"
cp deploy/hf-space/README.md "$STAGE/README.md"

uvx --from huggingface_hub hf upload "$SPACE" "$STAGE" . \
  --repo-type space \
  --delete "*" \
  --commit-message "Deploy $(git rev-parse --short HEAD)"

echo "Deployed. The Space rebuilds in a few minutes: https://huggingface.co/spaces/$SPACE"
