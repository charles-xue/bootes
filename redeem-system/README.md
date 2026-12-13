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

## 目录结构说明

- `frontend/` - 用户可见的网页界面
- `backend/` - 服务端代码，处理业务逻辑
- `channels/` - 各平台的充值接口适配器
- `migrations/` - 数据库迁移脚本

## License

MIT