# One Hub —— 竞品策略借鉴笔记

> **说明**：本目录只保留**业务策略分析**，竞品源码已剥离（只读、不参与运行）；以下均为可借鉴的业务设计思路，不含竞品代码。
> **性质**：通过 GitHub 工具通道抓取的**资料快照**，非完整源码 clone（本机 shell 网络被代理拦截）。
> **来源**：https://github.com/MartialBE/one-hub
> **抓取日期**：2026-12-13
> **许可证**：基于 one-api（MIT）二次开发；仓库 badge 显示 MIT 系。注意其数据库与原版 one-api **不兼容**，勿混用。
> **定位**：one-api 二次开发分支，主打「更全的运维/统计/商业化能力」。

## 值得借鉴的点（按对 bootes 的价值排序）

### 1. 用户仪表盘 + 管理员分析统计界面
- 新增用户仪表盘、管理员分析数据统计界面。
- → bootes 的 redeem 后台只有 `/api/admin/stats`（总订单/成功/失败/金额），缺趋势、按用户、按产品维度。这是最值得补的一块。

### 2. 完整分页与排序
- 支持完整的分页和排序（bootes 目前 `getOrders` 只按 created_at DESC，分页 total 用 stats 近似）。

### 3. 日志与可观测性
- 日志增加请求耗时。
- 支持 **Prometheus 监控**。
- 支持 **Uptime Kuma** 状态监控（环境变量/配置文件开启）。
- → bootes 只有 `/health` 返回静态 ok，没有 DB 连通性、订单积压、通道成功率等指标。

### 4. 精细化限流/计费
- 用户组 **RPM** 限流、模型按次收费、完成倍率自定义、模型通配符。
- → bootes 的限流是全局固定窗口（auth 10/min, redeem 20/min），没有按用户组维度。

### 5. 月度账单 / 用户分组自动升级
- 用户月度账单生成（环境变量/配置文件开启）。
- 用户分组自动升级。
- → 可做「按日/按月统计」聚合任务。

### 6. 登录方式
- **Webauthn** 登录（个人设置页注册凭证）。
- → 比密码更安全的选项，但工程量较大，优先级低。

### 7. 支付与账号类型
- 支持支付；Azure Speech 模拟 TTS；Telegram bot；渠道可配独立 http/socks5 代理；动态返回用户模型列表。

## 支持的供应商（部分）

OpenAI、Azure OpenAI、Anthropic、Gemini、百度文心、通义千问、讯飞星火、智谱、腾讯混元、百川、MiniMax、DeepSeek、Moonshot、Mistral、Groq、Bedrock、Cloudflare AI、Ollama、Midjourney、Suno、Cohere、Stability、Coze。

## 技术栈

Go 后端（基于 one-api）+ React 前端（Berry Free React Admin Template）；依赖 go-zero 的 token 限流器实现。

## 合规提醒

项目声明为个人学习使用，不保证稳定性；要求遵循 OpenAI 条款与《生成式人工智能服务管理暂行办法》，不得对中国地区公众提供未备案的生成式 AI 服务。
