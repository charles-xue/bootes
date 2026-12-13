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
| **发卡系统** | 商品管理、订单管理、支付集成、自动发货 | ✅ 独角数卡 |
| **兑换系统** | 卡密验证、Session提交、自动充值、状态查询 | ✅ 已开发 |
| **工单系统** | 售后工单、客服沟通（独角数卡内置） | ✅ 内置 |
| **API中转** | 多渠道LLM聚合、负载均衡、额度管理 | ✅ One API |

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

### 3. 初始配置

#### 3.1 配置发卡系统
首次访问会跳转到安装向导，配置数据库连接：
- 主机: `db`
- 端口: `3306`
- 用户名: `root`
- 密码: `dujiaoka2024`（可在 .env 中修改）
- 数据库: `dujiaoka`

#### 3.2 配置兑换系统
- 初始无可用通道，需在后台添加
- 生成卡密后，用户才能使用兑换功能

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
├── vendor/                # 上游第三方源码（只读，与 Polaris vendor 同义）
│   └── one-api/           # LLM API 中转站（justsong/one-api）
│       ├── Dockerfile
│       ├── docker-compose.yml
│       └── ...
│
├── data/                  # 运行时数据（git 忽略）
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