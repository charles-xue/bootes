# Bootes · AI 服务中转站 - 完整商业解决方案

一套完整的 AI 服务代充 + API 分发平台，类似于 flyrium 的商业模式。

## 系统架构

```
┌─────────────────────────────────────────────────────────────┐
│                        一套系统，全部搞定                     │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│   [用户访问]                                                 │
│   ├── http://你的IP/         ← 发卡商城（独角数卡）          │
│   ├── http://你的IP/redeem/ ← 兑换系统（我们开发的）         │
│   └── http://你的IP/api/    ← One API（LLM中转）            │
│                                                             │
│   [管理后台]                                                 │
│   ├── http://你的IP/admin   ← 商城后台                       │
│   ├── http://你的IP/redeem/admin.html  ← 兑换后台           │
│   └── http://你的IP/api     ← One API后台                   │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## 功能模块

| 模块 | 说明 | 状态 |
|------|------|------|
| **发卡系统** | 商品管理、订单管理、支付集成、自动发货 | ✅ 独角数卡（上游） |
| **兑换系统** | 卡密验证、Session提交、自动充值、状态查询/重试/退卡 | ✅ 已开发（充值通道需自行配置） |
| **用户中心** | 我的订单、令牌凭据、One API 令牌完成后自动发放 | ✅ 已开发（需配 `ONEAPI_*`） |
| **工单系统** | 售后工单、客服沟通（独角数卡内置） | ✅ 内置 |
| **API中转** | 多渠道LLM聚合、负载均衡、额度管理 | ✅ One API（上游） |
| **运维分析** | 按日趋势/商品分布/通道健康、订单审计、僵尸单回收、卡密库存/CSV 导出 | ✅ 已开发（竞品借鉴） |
| **商务运营** | 套餐模板、钱包余额、订阅、邀请返佣、优惠券、通知 | ✅ 已开发（见 `apps/redeem/README.md`） |
| **成本闭环** | One API 用量自动回拉 → 成本账本 → 毛利看板 + 财务对账 CSV | ✅ 已开发 |
| **令牌续费** | 对已发放令牌叠加额度/延长时长/覆盖，失败自动退卡 | ✅ 已开发（需配 `ONEAPI_*`） |
| **本地化计费账本** | 按本地化/多语种任务计次计费、账本归集与 CSV 报表（按用户隔离） | ✅ 已开发 |
| **试用场** | 用已发放令牌在内置 playground 试用对话，验证通道可用性 | ✅ 已开发 |
| **额度重置** | 管理员对令牌/用户额度重置（后台） | ✅ 已开发 |
| **订阅续费** | 订阅制订单的到期/续费调度，配合卡密兑换 | ✅ 已开发 |
| **用户门户** | 统一 `portal.html` 汇总订单、令牌、订阅、试用入口 | ✅ 已开发 |

> **竞品借鉴（忒修斯式迭代）**：`vendor/` 下有 6 份同类项目源码+参考档案（one-api / new-api / one-hub / sub2api / sub2api-relay / newapi-subscription-redeemer，含许可与借鉴点），见 `vendor/README.md`。兑换系统的分析看板、通道熔断、幂等提交、僵尸单回收、套餐模板、邀请裂变、用量审计、卡密库存即源于此。**只借鉴业务模型，不复制代码**（注意 AGPL/LGPL/无 LICENSE 义务）。

> **实现边界**：兑换系统本身已完整可用，但*真实充值*依赖你在后台配置通道——默认只有 `mock` 通道（确定性成功/失败，不调用任何外部服务），用于本地验证下单→退卡→重试流程。要真正发货，需新增 `http` 或 `oneapi` 通道并指向你的供应商 API（配置字段见 `apps/redeem/README.md`）。未配置真实通道前，请勿把它当成可直接营业的系统。

### One API 令牌自动发放 + 用户中心（新增）

- **自动发令牌**：配置 `ONEAPI_*` 环境变量后，订单一旦进入 `completed`，系统自动调用 One API 管理接口 `POST /api/token/` 创建 API Key，并把令牌写入独立的 `credentials.db`（不碰主库）。未配置时静默跳过，充值流程不受影响。
- **两种认证**：推荐直接配 `ONEAPI_SESSION_COOKIE`（管理员会话），或配 `ONEAPI_ADMIN_USER/PASSWORD` 让服务自动登录；密钥只来自环境变量，不入库、不经公开接口透传。
- **用户中心** (`/account`)：登录后查看自己的订单与已发放令牌。**归属只认 `user_id`**（服务端下单时从登录态绑定）；充值目标邮箱由用户自填、注册不验所有权，用它做归属会让攻击者抢注邮箱读取他人 API Key，故已移除。API：`GET /api/account/me`、`GET /api/account/credentials/:orderId`。
- **管理员补发** (`POST /api/account/oneapi/issue/:orderId`)：对已完成订单手动补发令牌；`GET /api/account/oneapi/status` 查看配置与发放数。
- 发放失败会记入凭据库 `status=failed` + 原因，便于对账；同一订单重复发放覆盖而非重复入库。

## 快速开始

### 1. 一键部署（推荐）

```bash
# 克隆项目
git clone https://github.com/your-repo/ai-service.git
cd ai-service

# 启动所有服务
docker-compose up -d
```

### 2. 访问地址

| 服务 | 地址 | 默认账号 |
|------|------|----------|
| 发卡商城 | http://你的IP | 自行注册 |
| 兑换系统 | http://你的IP/redeem/ | 暂无（需后台生成卡密） |
| One API | http://你的IP/api/ | root / 123456 |
| 商城后台 | http://你的IP/admin | 自行注册 |
| 兑换后台 | http://你的IP/redeem/admin.html | 见下方说明 |
| 自研反代网关 | http://你的IP/relay/v1/chat/completions | 需管理员发 key |

> **路由说明**：nginx 把 `/api/<兑换模块>`（auth/redeem/commerce/payment/relay-admin/relay-user/workspaces/ops 等）转到兑换系统，`/api/<其他>` 和 `/v1/*` 归 One API，`/relay/v1/*` 转到自研反代网关。生产环境须启用 HTTPS（见 `docs/HTTPS-SETUP.md`），否则支付宝回调与 OAuth 不工作。

### 3. 初始配置

#### 3.1 配置发卡系统
首次访问会跳转到安装向导，配置数据库连接：
- 主机: `db`
- 端口: `3306`
- 用户名: `root`
- 密码: `dujiaoka2024`（可在 .env 中修改）
- 数据库: `dujiaoka`

#### 3.2 配置兑换系统
- 首次启动会按 `.env` 中的 `ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD` 自动创建管理员，用它登录 `/redeem/admin.html`（幂等，改密码后需手动同步）
- 初始无可用通道，需在后台添加；默认 `mock` 通道不产生真实充值
- 生成卡密后，用户才能使用兑换功能
- `SESSION_SECRET` 必须设为强随机串（如 `openssl rand -hex 32`），否则会话重启即失效

#### 3.3 配置 One API
- 登录后添加渠道（API Key）
- 创建令牌供用户使用

## 目录结构

```
bootes/
├── docker-compose.yml     # 容器编排（5个服务）
├── nginx.conf             # Nginx 配置
├── .env.example           # 环境变量模板
├── README.md              # 本文档
│
├── apps/                  # 自研可运行应用
│   └── redeem/            # 兑换系统（我们开发的）
│       ├── Dockerfile
│       ├── docker-compose.yml
│       ├── frontend/      # 前端页面（Tailwind CSS）
│       │   ├── index.html     # 首页（卡密验证）
│       │   ├── submit.html    # 提交凭证
│       │   ├── result.html    # 结果展示
│       │   └── admin.html     # 管理后台
│       └── backend/       # 后端 API
│           ├── server.js
│           ├── db.js
│           └── routes/
│
├── vendor/                # 上游/竞品源码（只读，与 Polaris vendor 同义）
│   ├── one-api/           # 实际部署的中转底座（justsong/one-api）
│   ├── new-api/  one-hub/  sub2api/          # 中转竞品源码 + REFERENCE.md
│   └── sub2api-relay/  newapi-subscription-redeemer/  # 业务同构竞品 + REFERENCE.md
│
├── data/                  # 运行时数据（git 忽略）
│   ├── redeem.db / credentials.db / business.db / commerce.db / usage.db / usage-sync.db
├── packages/              # 可复用库占位
├── scripts/               # 启动/运维脚本
└── docs/                  # 设计文档
```

> 目录按 Polaris 同款 Monorepo 组织：自研服务放 `apps/`，第三方上游放 `vendor/`。Docker 内部靠服务名（`shop`/`redeem`/`one-api`）互访，改目录不影响编排。

## 二次开发指南

### 兑换系统开发

```bash
# 进入兑换系统目录
cd apps/redeem

# 开发模式（热重载）
cd backend
npm install
npm run dev

# 修改前端
# 直接编辑 frontend/ 下的 HTML 文件
# 使用 Tailwind CSS CDN，无需构建
```

### 自定义充值通道

编辑 `apps/redeem/backend/routes/channel.js`：

```javascript
// 示例：添加自定义充值通道
async function processRecharge(order, channel) {
  const channelConfig = JSON.parse(channel.config);
  
  switch (channel.type) {
    case 'chatgpt':
      return await processChatGPTRecharge(order, channelConfig);
    case 'claude':
      return await processClaudeRecharge(order, channelConfig);
    case 'custom':
      return await processCustomRecharge(order, channelConfig);
    default:
      throw new Error('不支持的通道类型');
  }
}
```

### 界面定制

前端使用 Tailwind CSS，可直接修改 HTML 文件：

```html
<!-- 修改主题色 -->
<script>
  tailwind.config = {
    theme: {
      extend: {
        colors: {
          brand: {
            500: '#22c55e',  // 改成你喜欢的颜色
          }
        }
      }
    }
  }
</script>
```

## 运维

### 数据备份

所有 SQLite 库都开着 WAL 模式，**不要直接 `cp *.db`**（会丢未 checkpoint 的事务）。用内置脚本做一致性快照：

```bash
# 本地直连部署（数据在 apps/data）
node scripts/backup-db.js

# Docker 部署（数据在 redeem-data）
node scripts/backup-db.js --src ./redeem-data --dst ./backups --keep 14
```

脚本用 `VACUUM INTO` 生成含 WAL 的完整快照，按时间戳分目录，自动保留最近 `--keep` 批（默认 7）。建议加 crontab 定时执行：

```bash
0 4 * * * cd /path/to/bootes && node scripts/backup-db.js --src ./redeem-data >> /var/log/bootes-backup.log 2>&1
```

恢复：停服务 → 用对应快照覆盖 `apps/data/`（或 `redeem-data/`）下的 `.db` 文件 → 重启。

### 启用 HTTPS

见 `docs/HTTPS-SETUP.md`（certbot + nginx-https.conf，含回调地址改写清单）。

## 常见问题

### Q: 没有域名能用吗？
A: 可以，用 IP + 路径访问（如 http://123.45.67.89/redeem/）

### Q: 支付怎么接？
A: 
- 国内：支付宝/微信（需要企业资质）
- 海外：Stripe
- 最简单：USDT（不需要资质）

### Q: 充值渠道哪里找？
A: 需要自己对接菲律宾/土耳其等地区的供应商，或者找现成的代充 API

### Q: 怎么修改端口？
A: 编辑 docker-compose.yml 中的 ports 配置

## 技术栈

- **发卡**: 独角数卡 v2.0.4 (PHP)
- **兑换**: Node.js + Express + SQLite
- **API中转**: Go + One API
- **数据库**: MySQL 8.0
- **前端**: Tailwind CSS
- **容器**: Docker + Docker Compose

## 许可证

MIT License