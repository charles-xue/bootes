# 兑换系统 (Redeem System)

AI 服务代充卡密兑换系统，支持 ChatGPT Plus/Pro 等服务的自动充值。

## 功能特性

- 卡密验证与核销
- Session 登录凭证提交
- 账号信息查询（当前套餐、到期时间）
- 自动充值通道
- 实时充值状态反馈
- 多套餐支持

## 系统架构

```
├── frontend/          # 前端页面
│   ├── index.html    # 首页/卡密验证
│   ├── submit.html   # 提交凭证
│   └── result.html   # 结果展示
├── backend/          # 后端 API
│   ├── server.js     # 主服务
│   ├── routes/       # 路由
│   ├── services/     # 业务逻辑
│   └── channels/     # 充值通道（对接各平台）
├── config/           # 配置文件
└── docker-compose.yml # 一键部署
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
| DB_TYPE | 数据库类型 (sqlite/mysql) | sqlite |
| DB_PATH | SQLite 数据库路径 | ./data/redeem.db |
| SESSION_SECRET | Session 密钥 | random |
| REDEEM_CODE_LENGTH | 卡密长度 | 16 |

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

运行测试：`cd backend && npm test`。

## 目录结构说明

- `frontend/` - 用户可见的网页界面
- `backend/` - 服务端代码，处理业务逻辑
- `channels/` - 各平台的充值接口适配器
- `migrations/` - 数据库迁移脚本

## License

MIT