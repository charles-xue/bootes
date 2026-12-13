# Bootes 目录结构

按 Polaris Monorepo（`apps/` + `packages/` + `vendor/`）架构分层组织：

```text
.
├── apps/                        # 自研可运行应用
│   └── redeem/                  # 兑换系统（Node.js + Tailwind 前端）
│       ├── backend/             # server.js / db.js / routes
│       ├── frontend/            # 纯 HTML 页面（CDN Tailwind，无需构建）
│       ├── Dockerfile
│       └── docker-compose.yml   # 单独运行兑换系统时用
├── vendor/                      # 上游第三方源码（只读）
│   └── one-api/                 # justsong/one-api（嵌套 git 已改 .git.bak-nested）
├── packages/                    # 可复用库占位
├── data/                        # 运行时数据（redeem.db 等，git 忽略）
├── scripts/                     # 部署/运维脚本
├── docs/                        # 设计文档
├── docker-compose.yml           # 顶层编排（shop/redeem/one-api/db/nginx）
├── nginx.conf                   # 反向代理（按服务名转发）
└── .env.example                 # 环境变量模板
```

## 关键点

- **自研 vs 上游**：自研服务放 `apps/`，第三方上游源码放 `vendor/`（只读）。
- **Docker 网络隔离目录名**：容器间靠服务名 `shop` / `redeem` / `one-api` 互访（`nginx.conf` 的 `proxy_pass`），移动目录只改 `docker-compose.yml` 的 `build.context`。
- **数据卷**：`./redeem-data`、`./one-api-data`、`./mysql-data`、`./shop/uploads` 为运行时卷，`data/` 内 `redeem.db` 不入库。

## 部署

```bash
scripts/deploy.sh          # 或 docker-compose up -d --build
```
