---
summary: Workspace rules and directory conventions for Bootes (AI 服务中转站).
---

# Workspace Guidelines (`Bootes Monorepo`)

## Directory Layout

- `apps/`: Self-developed runnable applications.
  - `apps/redeem/`: 兑换系统 (Node.js + Tailwind CDN frontend, no build step). `backend/` (server.js/db.js/routes), `frontend/` (plain HTML).
- `vendor/`: Upstream third-party source, read-only (Polaris `vendor/` semantics).
  - `vendor/one-api/`: justsong/one-api source (nested git renamed to `.git.bak-nested`). Deployed via official image `justsong/one-api:latest`; source kept for reference only. Do not edit upstream here.
- `packages/`: Shared library placeholder (currently unused).
- `apps/data/`: Runtime data (`redeem.db`, `credentials.db`, gitignored). Paths come from `../../data` in `apps/redeem/backend/db.js` and `credential-store.js`.
- `scripts/`: Deploy/ops scripts (`deploy.sh`).
- `docs/`: Design docs including `STRUCTURE.md`.
- `docker-compose.yml`: Top-level orchestration (shop / redeem / one-api / db / nginx).
- `nginx.conf`: Reverse proxy by **service name** (`shop`/`redeem`/`one-api`) — moving directories does not affect it.

## Docker & Path Conventions

- Containers talk via service names, not host paths. Only `docker-compose.yml` `build.context` references host dirs (`./apps/redeem`).
- Volumes `./redeem-data`, `./one-api-data`, `./mysql-data`, `./shop/uploads` are runtime data — never commit.
- Default One API creds: root / 123456. Never commit real keys; use `.env` (gitignored).
- Deploy: `docker-compose up -d --build` or `scripts/deploy.sh`.

## Safety

- Never commit secrets / `.env` / `*.db` / runtime data.
- Keep self-developed code in `apps/`; upstream stays read-only in `vendor/`.
