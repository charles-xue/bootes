# New API —— 竞品策略借鉴笔记

> **说明**：本目录只保留**业务策略分析**，竞品源码已剥离（只读、不参与运行）；以下均为可借鉴的业务设计思路，不含竞品代码。
> **性质**：本报告是通过 GitHub 工具通道抓取的**资料快照**，不是完整源码 clone（本机 shell 网络被代理拦截，无法 git clone）。
> **来源**：https://github.com/QuantumNous/new-api （旧地址 Calcium-Ion/new-api 已重定向至此）
> **抓取日期**：2026-12-13
> **许可证**：**AGPL-3.0**。⚠️ 修改后若通过网络对外提供服务，须向用户公开修改后的源码。因此本项目只借鉴**设计思路**，不复制代码。

## 定位

自托管的 AI 网关（AI gateway for models, applications, and agents）。统一接入上游模型服务，对客户端暴露一致的 API，集中管理路由、访问控制、用量与成本。上游覆盖 OpenAI / Anthropic / Google Gemini / Azure / AWS Bedrock / Vertex AI / DeepSeek / Qwen 等。

## 值得借鉴的点（按对 bootes 的价值排序）

### 1. 插件化架构（最核心）
- **Provider plugin**：把上游供应商变成一种渠道类型，包含路由、协议转换、模型定义、静态密钥、登录流程与 token 刷新、余额查询、每渠道配置、定时 hook。
- **Request plugin**：作用于 ingress → request → outbound → egress → reply → report 生命周期，内置 request filter / redaction / parameter override / reasoning effort / image compression / content moderation。
- **插件市场**：官方源 + 社区源，按 code 查找、安装计数、下架警告、README/CHANGELOG 校验。
- 独立 Go module：`relaykit`（协议 DTO 与转换）、`pluginkit`（插件 API）、`tokenkit`（token 计数）。
- → bootes 的充值通道（`services/recharge.js`）目前是 switch-case，可借鉴「适配器 + 配置驱动」的方向。

### 2. 计费与用量体系
- token 计数、prompt cache 计费（含 12h cache 写入单独计价）、图片按张计费、任务插件定价、表达式定价。
- 产品化：模型广场、推荐/用量排序、成本估算器、定价页、用量日志详情。
- → bootes 的 `statistics` 表建了从不写，可借鉴「按日聚合 + 用量明细」的思路。

### 3. 会话与安全
- 无状态 token（`refactor(auth): replace dashboard sessions with stateless tokens`）、session control。
- `SESSION_COOKIE_SECURE` / `SESSION_COOKIE_TRUSTED_URL` / `TRUSTED_PROXIES` 等反向代理安全配置。
- 细粒度管理员权限、request plugin 配置仅 root 可读。
- → bootes 已做 token HMAC 入库与 CORS 白名单，可借鉴「可信代理配置」。

### 4. 多节点同步与系统任务
- 各节点每 3s 轮询最新 system task topic，按版本号应用配置。
- 每日清理过期 system task。
- → bootes 单机 SQLite 部署暂不需要，但多实例规模化的方向可参考。

### 5. 可观测性与运维
- Docker / Compose（默认 PostgreSQL + Redis）、systemd unit、makefile。
- SQL_DSN / LOG_SQL_DSN（独立日志库，支持 ClickHouse）/ REDIS_CONN_STRING。
- 多语言（en / zh-CN / zh-TW / fr / ja）。

## 技术栈

后端 Go + Gin；前端 React 19 + TypeScript + Rsbuild + TanStack + Tailwind CSS 4（Bun 构建）；存储 SQLite / MySQL ≥5.7.8 / PostgreSQL ≥9.6，可选 Redis；JS 沙箱插件运行时（MoeForge/moejs、moego）。

## 顶层目录

`router/ middleware/ controller/ relay/ service/ model/` + 独立模块 `relaykit/ pluginkit/ tokenkit/`，另有 `plugins/ i18n/ oauth/ web/ electron/ e2e/`。

## 合规提醒

README 明确要求：仅用于合法授权的 API 网关场景；对外提供生成式 AI 服务须完成备案、许可、内容安全、实名、日志留存、税务、上游授权等义务。
