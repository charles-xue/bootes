# Sub2API —— 竞品策略借鉴笔记

> **说明**：本目录只保留**业务策略分析**，竞品源码已剥离（只读、不参与运行）；以下均为可借鉴的业务设计思路，不含竞品代码。
> **性质**：通过 GitHub 工具通道抓取的**资料快照**，非完整源码 clone。
> **来源**：https://github.com/Wei-Shaw/sub2api
> **抓取日期**：2026-12-13
> **许可证**：**LGPL-3.0 or later**（Copyright © 2026 Wesley Liddick）。
> **定位**：订阅额度分发网关——把 AI 产品订阅（OAuth 账号）的 API 配额统一分发、计量、计费。

## 解决什么问题

团队/多用户共享上游订阅账号时：账号凭证不能直接分发、无法精确知道每人消耗、难以限制并发与速率、缺统一管理后台、支付能力要另建系统。Sub2API 用一层网关统一接入上游账号，生成平台自己的 API Key 分发给用户，由平台做鉴权、调度、转发、计量、计费。

## 值得借鉴的点（按对 bootes 的价值排序）

### 1. 精确 token 级计费 + 成本计算
- 按 token 记录每次请求用量与成本，不只是「订单成功/失败」。
- → bootes 的订单只记录 status 和卡面价，无实际用量回传。若有成本对账需求可借鉴。

### 2. 智能调度 + 粘性会话（sticky sessions）
- 按账号状态选上游；粘性会话保证同一用户落到同一上游（对有状态账号很重要）。
- → bootes 的 `pickChannel` 仅按 channelName / target_plan 字符串匹配 / 取第一个，无优先级轮询、无健康检查、无粘性。这是明确的迭代点。

### 3. 并发控制 + 双维度限流
- 按用户、按账号分别设并发限制；请求速率 + token 速率双维度限流。
- → bootes 目前是全局 IP 固定窗口，无并发上限。

### 4. 内置支付系统
- EasyPay / 支付宝 / 微信 / Stripe，用户自助充值，无需独立支付服务。
- → bootes 依赖独角数卡外部发卡商城，支付是分离的。是否内置支付属于业务决策。

### 5. 复合组（Composite Groups）
- 管理员配置路由层，把请求模型解析到具体 provider；用 group 隔离不同上游（如 Anthropic Claude 与 Antigravity Claude 不能混在同一会话上下文）。
- → 借鉴「分组隔离」思想，bootes 的多通道应按 group 显式隔离。

### 6. 外部系统集成
- 可通过 iframe 嵌入外部系统（如工单系统）扩展管理后台。
- → bootes 的工单是独角数卡内置，可用 iframe 统一门户体验。

### 7. Simple Mode
- `RUN_MODE=simple` 面向个人/内部团队：seed 默认分组、隐藏 SaaS 功能、跳过 billing；生产需 `SIMPLE_MODE_CONFIRM=true`。
- → 借鉴「降低上手门槛」的分层配置思路。

## 特定平台支持

Grok/xAI（OAuth 订阅 + xAI API Key，Responses/messages/chat 及图像视频）、TypeSafe/Jev、Antigravity（Claude/Gemini 专用端点 + 混合调度）、异步图像任务（提交 + 轮询）。

## 技术栈

后端 Go 1.27 + Gin + Ent；前端 Vue 3.4+ / Vite 5+ / TailwindCSS；存储 PostgreSQL 15+ / Redis 7+；Docker 一键部署 / systemd 脚本 / Apple container。

## 合规提醒

README 强调 ToS 风险（逆向订阅账号可能违反上游服务条款）、仅供技术学习、作者未授权任何商业运营。本项目只借鉴架构思路，不涉及逆向订阅。
