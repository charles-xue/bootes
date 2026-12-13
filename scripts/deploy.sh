#!/usr/bin/env bash
# Bootes one-command deploy: build & start all services.
set -e
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
docker-compose up -d --build
echo "Bootes started. See README.md for service URLs."
