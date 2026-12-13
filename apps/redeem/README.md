# 兑换系统 (Redeem System)

AI 服务代充卡密兑换系统，支持 ChatGPT Plus/Pro 等服务的自动充值。

## 功能特性

- 卡密验证与原子核销（防并发复用）
- Session 登录凭证提交、账号信息查询
- 自动充值通道（mock / http / oneapi），失败自动退卡、可重试
- 请求幂等（`Idempotency-Key`）、僵尸订单自动回收
- 通道健康度：连续失败自动熔断，按成功率调度
- 管理员分析：按日趋势、商品分布、通道健康、订单审计轨迹
- 用户中心（我的订单、令牌凭据，按 owner 隔离，不回传会话凭证）
- One API 令牌完成后自动发放（可配，未配置时静默跳过）
- 用户认证（登录/注册、HMAC token 入库）、限流、CORS 白名单
- 前端全链路接通：提交携带幂等键与登录态、订单归属用户中心、`refunded` 终态提示、10 分钟轮询超时保护

## 系统架构

```
├── frontend/              # 前端页面（Tailwind CDN，无构建）
│   ├── index.html         # 首页/卡密验证
│   ├── submit.html        # 提交凭证
│   ├── result.html        # 结果展示
│   ├── login.html         # 登录/注册
│   ├── account.html       # 我的订单 / 已发令牌
│   └── admin.html         # 管理后台（含数据分析）
├── backend/               # 后端 API
│   ├── server.js          # 主服务（含启动回收/定时巡检）
│   ├── db.js              # SQLite 数据层（事务/统计/审计/幂等/熔断）
│   ├── routes/            # auth / redeem / admin / channel / account
│   ├── services/          # recharge / oneapi-client / credential-store / auto-issue
│   ├── middleware/rateLimit.js
│   └── test/              # node:test 单元测试
├── Dockerfile
├── docker-compose.yml     # 本地单机调试（生产请用仓库根编排）
└── .env.example
```

## 部署方式

### Docker 部署（推荐）

```bash
docker-compose up -d
```

### 手动部署

```bash
# 安装依赖
cd backend
npm install

# 启动服务
node server.js
```

## 环境变量

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| PORT | 服务端口 | 3000 |
| DB_PATH | SQLite 数据库路径 | ./data/redeem.db |
| SESSION_SECRET | Session/HMAC 密钥（生产必填强随机串） | 随机临时值（重启失效） |
| ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD | 首次启动引导创建管理员（幂等） | 无（跳过创建） |
| ALLOWED_ORIGINS | CORS 白名单，逗号分隔 | 空（仅同源） |
| REDEEM_CODE_LENGTH | 卡密长度 | 16 |
| STALE_ORDER_MINUTES | 僵尸订单回收阈值（分钟） | 30 |
| CHANNEL_CIRCUIT_THRESHOLD | 通道熔断的连续失败次数 | 3 |
| CHANNEL_CIRCUIT_COOLDOWN_MIN | 熔断冷却时长（分钟） | 10 |
| ONEAPI_BASE_URL / ONEAPI_ADMIN_USER / ONEAPI_ADMIN_PASSWORD | One API 管理端地址与管理员账号（密码非空才启用自动发卡；compose 内 baseUrl 用 `http://one-api`） | 无 |
| ONEAPI_SESSION_COOKIE | 可选的固定会话 Cookie（避免每次登录） | 无 |
| ONEAPI_DEFAULT_QUOTA | 自动发放令牌的默认额度 | 0 |
| ONEAPI_TIMEOUT_MS | 调用 One API 的超时（毫秒） | 8000 |
| COMMERCE_DB_PATH | 商务域数据库路径（订阅/钱包/邀请/用量） | ./data/commerce.db |
| REFERRAL_REWARD_CENTS | 一级邀请返佣（分/笔） | 100 |
| TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID | Telegram 通知渠道（未配置则该渠道标记发送失败） | 无 |
| NOTIFY_EMAIL_WEBHOOK | 邮件通知 webhook（POST JSON: to/subject/text） | 无 |

## 商务域（订阅 / 钱包 / 邀请 / 毛利）

独立的 `commerce.db`，不改 `redeem.db` 表结构。金额一律用「分」整数，钱包余额 = 流水求和，所有资金操作带唯一 `ref_id` 幂等。

- **套餐订阅**：管理员建套餐（额度包 / N 天订阅），用户用余额兑换，支持优惠券（首单立减 / 百分比）与分组折扣；到期扫描自动置 `expired`。
- **余额钱包**：失败/退卡订单可申请「退到余额」，此时卡密被标记 `credited` 不可再用，**杜绝既退钱又留卡的双重得利**；管理员可按唯一 refId 调整余额。
- **一级邀请返佣**：邀请码注册绑定，订单完成时给邀请人返佣（仅一级，符合合规）；重复结算由唯一约束兜底。
- **毛利看板**：收入取订单金额、成本取用量上报（`POST /api/commerce-admin/usage`），按日期对齐算毛利。
- **通知队列**：订单成功/失败、退款、订阅开通/到期、返佣入队，每分钟 flush；渠道支持 `log`（默认）/ `telegram` / `email` webhook。

用户侧接口（均需登录）：`/api/commerce/overview`、`/plans`、`/subscribe`、`/wallet`、`/refund-to-balance`、`/invite/bind`、`/referrals`、`/coupon/preview`、`/usage`、`/notifications`。
管理侧接口（需管理员）：`/api/commerce-admin/margins`、`/plans`、`/groups`、`/coupons`、`/wallet/adjust`、`/usage`、`/notifications/flush`、`/refunds`。

> 注意：默认套餐是「余额充值券」，需要用管理员接口 `/api/commerce-admin/wallet/adjust` 先给用户充余额才能兑换。真实支付通道（支付宝/微信/Stripe）尚未接入，当前为余额内核闭环。

## 支付宝当面付（真实支付通道）

用 Node 内置 `crypto` 实现 RSA2(SHA256withRSA) 签名/验签，**不依赖官方 SDK**。默认 mock 模式无需密钥即可跑通全流程；真实收款需企业资质并在支付宝开放平台创建应用、配置密钥。

### 配置

| 变量 | 说明 |
|------|------|
| `ALIPAY_APP_ID` / `ALIPAY_PRIVATE_KEY` / `ALIPAY_PUBLIC_KEY` | 应用 ID、应用私钥、支付宝公钥（三者齐全才启用真实调用） |
| `ALIPAY_SANDBOX` | `true` 用沙箱网关 `openapi-sandbox.dl.alipaydev.com`，默认生产网关 |
| `ALIPAY_NOTIFY_URL` | 异步通知地址，公网需可达，如 `https://your-domain.com/api/payment/notify` |
| `ALIPAY_MOCK` | `true` 时无需密钥即可模拟支付（仅本地演示，绝不可生产开启） |
| `PAYMENT_DB_PATH` | 支付单账本路径，默认 `apps/data/payment.db` |

### 流程

1. 用户在 `/api/payment/create` 提交金额（分）→ 服务端定价创建支付单 → 调 `alipay.trade.precreate` 生成二维码。
2. 用户扫码支付，支付宝向 `ALIPAY_NOTIFY_URL` 推送异步通知。
3. `/api/payment/notify` 依次校验：**RSA2 验签 → out_trade_no 必须是服务端创建的单 → total_amount 与订单金额分毫不差 → 状态合法**，全部通过才入账。
4. 入账用 `credit({ refId: out_trade_no })`，重复通知天然幂等；失败返回 `fail` 让支付宝重投，不会漏账。
5. 用户也可调 `/api/payment/sync/:outTradeNo` 主动查单对账（`alipay.trade.query`），防通知丢失。

**安全不变量**：金额永远以服务端订单为准，回调携带的金额只用于校验、绝不用于入账；未验签或金额不符的通知一律拒绝。这是防止「1 分钱买 100 元额度」的关键。

管理员可退款：`POST /api/payment/admin/refund/:outTradeNo`（调支付宝退款接口 + 扣回钱包余额，用独立 refId 记账）。

### 接口

| 接口 | 说明 |
|------|------|
| `GET /api/payment/status` | 支付能力状态（是否配置真实密钥 / mock / 沙箱） |
| `POST /api/payment/create` | 创建扫码支付单（登录） |
| `GET /api/payment/orders` | 我的支付单（登录） |
| `POST /api/payment/notify` | 支付宝异步通知（免登录，靠验签鉴权） |
| `POST /api/payment/sync/:outTradeNo` | 主动查单对账（登录） |
| `GET /api/payment/admin/refunds` | 退款台账（管理员） |
| `POST /api/payment/admin/refund/:outTradeNo` | 退款（管理员） |

## 订阅账号反代网关（可选，风险自担）

标准 OAuth 2.0 授权码 + PKCE 框架：用户到官方授权页显式同意 → 服务端换取 token（AES-GCM 加密落库）→ 账号池按平台/模型调度 → `/v1/*` 用网关 key 鉴权转发 → 用量审计与额度扣减。

> ⚠️ **把订阅账号配额通过 API 分发可能违反上游服务条款，风险自负。使用前必读 `docs/RELAY-COMPLIANCE.md`。** 未配置 OAuth 凭据且账号池为空时，网关完全不工作。

管理接口：`/api/relay-admin/{status,oauth/authorize-url,accounts,keys,usage}`；网关入口：`/v1/models`、`/v1/chat/completions`（网关 key 用 `Authorization: Bearer bk-...`）。

## 充值通道

目前支持以下充值通道（需配置对应的 API）：

- [ ] ChatGPT Plus/Pro（需接入 OpenAI 官方 API 或菲律宾渠道）
- [ ] Claude Pro（需接入 Anthropic API）
- [ ] Gemini Advanced（需接入 Google API）

### 已实现的通道适配器

后台「充值通道」里新增通道时，type 选 `mock`、`http` 或 `oneapi`，config 填 JSON：

```json
{
  "url": "https://upstream.example.com/recharge",
  "method": "POST",
  "headers": { "Content-Type": "application/json" },
  "apiKeyHeader": "X-Api-Key",
  "apiKey": "上游密钥",
  "body": "{\"orderId\":\"{{orderId}}\",\"email\":\"{{email}}\",\"plan\":\"{{plan}}\",\"session\":\"{{session}}\"}",
  "successField": "ok",
  "timeoutMs": 8000
}
```

- `mock`：不调用上游，用于本地联调；配置 `{"mock_success": false}` 可强制失败以验证退卡与重试。
- `http` / `oneapi`：按上面配置发真实 HTTP 请求；`{{orderId}} / {{email}} / {{plan}} / {{session}} / {{code}}` 会按 JSON 上下文安全插值。
- 可用 `accountUrl` + `accountHeaders` 配置真实的账号查询接口；未配置时 `/api/redeem/check-account` 会返回 `mock: true`。

### 兑换闭环

1. `/api/redeem/submit` 在 `BEGIN IMMEDIATE` 事务里原子领取卡密并建单，杜绝并发复用。
2. 立即调用所选充值通道；成功 → `completed`，失败 → `failed` 并在同一事务退卡为 `refunded`。
3. 失败订单可用 `POST /api/redeem/retry/:orderId`（需登录）重新领取卡密并重试；管理员也可走 `/api/channel/process/:orderId` 手工重放。

### 新增的管理接口

| 接口 | 说明 |
|------|------|
| `GET /api/admin/analytics?days=7` | 按日趋势 + 商品分布 + 通道健康度 |
| `GET /api/admin/orders/:orderId/events` | 订单状态流转审计轨迹 |
| `GET /health` | 最小探活（公开）；带管理员 token 时附带 DB/积压/通道健康快照 |

### 幂等提交

`POST /api/redeem/submit` 可带 `Idempotency-Key` 请求头。相同 key 的重试会返回首次结果，不会重复下单或重复调用充值通道；处理中的重复请求返回 409。key 以 SHA-256 摘要入库，不存明文。

### 通道熔断

通道连续失败达到 `CHANNEL_CIRCUIT_THRESHOLD`（默认 3）后，自动熔断 `CHANNEL_CIRCUIT_COOLDOWN_MIN`（默认 10）分钟，期间不参与自动调度；管理员手工指定仍可用。成功后连续失败计数清零。

运行测试：`cd backend && npm test`（当前 20 个用例，无需外部依赖）。

## 目录结构说明

- `frontend/` - 用户可见的网页界面
- `backend/` - 服务端代码（数据层/路由/适配器/中间件/测试）
- `vendor/`（项目根）- 竞品参考档案（`../vendor/*/REFERENCE.md`），只读

## License

MIT