# HTTPS 启用指南

支付宝异步通知、OAuth 回调、OpenAI 兼容 API 在生产环境都要求 HTTPS。仓库提供 `nginx-https.conf` 作为开箱模板，默认部署仍是 HTTP，按需切换。

## 前置条件

- 一个解析到本机的域名（下面用 `example.com` 举例）
- 服务器放行 80 / 443 端口
- 已完成基础部署（`docker-compose up -d --build`，HTTP 能正常访问）

## 步骤

### 1. 申请证书（Let's Encrypt，免费）

在宿主机安装 certbot，用 Webroot 方式申请（不占用 80 端口，无需停 nginx）：

```bash
mkdir -p certbot-www certs
certbot certonly --webroot -w ./certbot-www \
  -d example.com --agree-tos -m you@example.com
```

证书会落到 `./certs/live/example.com/`（certbot 默认路径是 `/etc/letsencrypt`，若用上面的命令需把目录软链或改 `--config-dir ./certs`）。推荐直接指定目录：

```bash
certbot certonly --webroot -w ./certbot-www --config-dir ./certs \
  --work-dir ./certbot-work --logs-dir ./certbot-logs \
  -d example.com --agree-tos -m you@example.com
```

### 2. 修改配置模板

编辑 `nginx-https.conf`，把证书路径里的域名换成你的域名（出现两处）：

```
ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;
```

注意：容器内路径是 `/etc/letsencrypt/...`，对应宿主机 `./certs/`（见 compose 挂载）。所以上面写 `example.com` 时，宿主机证书须在 `./certs/live/example.com/`。

### 3. 切换 compose 挂载

编辑 `docker-compose.yml` 的 `nginx` 服务：

```yaml
ports:
  - "80:80"
  - "443:443"          # 取消注释
volumes:
  # - ./nginx.conf:/etc/nginx/nginx.conf:ro        # 注释掉
  - ./nginx-https.conf:/etc/nginx/nginx.conf:ro    # 取消注释
  - ./certs:/etc/letsencrypt:ro
  - ./certbot-www:/var/www/certbot:ro
```

### 4. 生效与验证

```bash
docker-compose up -d --force-recreate nginx
curl -I https://example.com/redeem/          # 应返回 200
curl -I http://example.com/                  # 应返回 301 到 https
```

### 5. 自动续期

Let's Encrypt 证书 90 天过期，加一条 crontab：

```bash
# 每天凌晨 3 点检查续期，并让 nginx 重载
0 3 * * * certbot renew --config-dir /path/to/certs --webroot -w /path/to/certbot-www --quiet && docker exec ai-nginx nginx -s reload
```

## 需要同步改成 https 的外部地址

启用 HTTPS 后，以下几处必须改成 `https://` 开头，否则回调/跳转会失败：

| 配置项 | 位置 | 示例 |
|---|---|---|
| `ALIPAY_NOTIFY_URL` | `.env` | `https://example.com/api/payment/notify` |
| `ALIPAY_RETURN_URL` | `.env` | `https://example.com/redeem/result.html` |
| `OAUTH_REDIRECT_URI` | `.env` | `https://example.com/oauth/callback` |
| `ALLOWED_ORIGINS` | `.env` | `https://example.com` |
| 自研网关调用地址 | 用户文档 | `https://example.com/relay/v1/chat/completions` |

改完 `docker-compose up -d --force-recreate redeem` 让环境变量生效。

## 反向代理下的路由约定（HTTP / HTTPS 两份配置一致）

| 路径 | 上游 | 说明 |
|---|---|---|
| `/api/<兑换模块>` | redeem | auth / redeem / admin / account / payment / commerce / relay-admin / workspaces / reminders 等 |
| `/api/<其他>` | one-api | One API 管理接口 |
| `/v1/*` | one-api | 兑换发出的 key 走这里调 LLM |
| `/relay/v1/*` | redeem（改写为 `/v1/*`） | 自研订阅账号反代网关 |
| `/oauth/callback` | redeem | OAuth 授权回调 |
| `/redeem/*` | redeem | 兑换系统前端页面 |
| `/`、`/admin/` | shop | 独角数卡发卡站 |

> 改动路由时务必同步修改 `nginx.conf` 和 `nginx-https.conf` 两份文件；`apps/redeem/backend/test/nginx-contract.test.js` 只校验 `nginx.conf`，请在切换 HTTPS 前人工比对另一份。
