# Sub2Relay —— 竞品策略借鉴笔记

> **说明**：本目录只保留**业务策略分析**，竞品源码已剥离（无 LICENSE、且只读不参与运行）。来源 https://github.com/AuuCoder/sub2api-relay 。
> ⚠️ **只研究业务模型，禁止复制代码**；以下均为可借鉴的「业务点」而非实现。
> 文中的 `source/...` 路径指当时的源码结构，仅为定位业务点，源码现已不在本仓库。

## 为什么它是最值得研究的竞品

它的业务定位和 bootes 几乎重合：**卖 API 订阅 → 发卡 → 激活 → 充值 → 额度控制 → 调用审计 → 后台运营**。
差别在它做得更完整（尤其**套餐模板、邀请裂变、用量审计、充值续费**四块），正好是 bootes redeem 系统当前缺失的业务能力。

## 数据模型（source/server/types.ts，业务点金矿）

| 实体 | 关键字段 | 对 bootes 的业务启示 |
|---|---|---|
| `Template` 套餐模板 | durationDays / rpm / concurrentSessions / 日周月总额度 / dailyResetMode / providerGroup / allowNewPurchase / allowRecharge | bootes 卡密现在是扁平的 `type/productName/price`，应升级为「模板驱动」的结构化套餐 |
| `Order` 订单 | mode(new_purchase\|recharge_existing) / originalAmount / discountAmount / finalAmount / inviteCode / inviterCdkId / status(pending\|submitted\|paid\|cancelled) | bootes 订单无「新购 vs 续费」之分、无折扣/邀请归因字段 |
| `Cdk` 卡密 | expiresAt / usageCount / totalCostUsd / limitHistory / inviteCode / inviteCount / rechargeMode | 卡密应有生命周期（激活→有效期→用量累计→续费历史） |
| `UsageRecord` 用量 | model / tokens / costUsd / statusCode / ttfbMs / retryCount / costSource | bootes 完全无用量与成本回传，无法做毛利对账 |
| `SiteSettings` | paymentMode / inviteEnabled / inviteDiscountPercent / inviteRewardTotalUsd / helpContent | 运营配置应进 DB 由后台管理，而非写死 |

## 核心业务能力（按对 bootes 的价值排序）

1. **套餐模板（Template）** — 结构化套餐：时长、日/周/月/总额度、RPM、并发会话、重置模式、上游分组、是否允许新购/续费。
   → bootes 迭代点：redeem 增加 plans 表 + 后台套餐管理 + 卡密引用模板。
2. **邀请裂变（Invite）** — 邀请码折扣 + 邀请奖励（USD），订单携带 inviterCdkId 做归因。
   → bootes 迭代点：用户邀请码、注册绑定邀请人、订单折扣与奖励入账。
3. **用量审计（Usage）** — 每次调用记录模型/token/成本/状态码/TTFB/重试次数，用户侧可查「最近调用 + 用量汇总」，管理员看板可筛选。
   → bootes 迭代点：usage 表 + 用户中心用量页 + 后台成本分析。
4. **充值续费（Recharge）** — 区分「新购」与「续费已有卡」；续费模式 extend_duration / boost_quota / overwrite；限额变化时间线（LimitHistorySnapshot）可视化。
   → bootes 迭代点：订单 mode 字段 + 续费确认流程 + 限额时间线。
5. **订单审核流** — pending → submitted → paid → cancelled，管理员 confirm/cancel，人工支付审核 + mock 自动支付两种模式。
   → bootes 现有「支付在独角数卡、兑换在 redeem」的分工不同，是否引入审核流属业务决策；若要一体化可借鉴。
6. **本地 Key 主子体系** — 主 Key 下可建子 Key，各自限额（5h/日/周/月/总）与并发会话。
   → bootes 目前一单一令牌，子 Key 可做「一个账号多设备分发」场景。
7. **运营配置** — 站点标题/客服/支付说明/邀请开关/折扣比例全部后台可配，前台 `/api/public/site` + `/api/public/catalog` 拉取。
   → bootes 前端多为写死文案，可借鉴「配置驱动前台」。

## API 路由面（source/server/index.ts）

公开：`/api/public/site`、`/api/public/catalog`、`/api/orders/preview`
订单：`/api/orders`、`/api/orders/:no/submit-payment`、`/api/orders/:no/mock-pay`
兑换：`/api/redeem/recharge/preview|confirm`、`/api/redeem/:cdk/activate`、`/api/redeem/:cdk/usage-summary|recent-usage|limit-history|api-keys`
管理：`/api/admin/dashboard|site|templates|templates/:id/cdks`、`/api/admin/orders/:id/confirm|cancel`
网关：`/v1/models` 聚合

## 技术栈

React 19 + Vite + TS 前端；Express 5 + TS 后端；存储 `data/db.json`（JSON）；Docker Compose 部署。
安全管理员会话、CSRF、防爆破锁定、CORS 白名单。

## 合规提醒

无 LICENSE（不可复制代码）；上游订阅账号逆向可能违反 ToS。本项目只吸收业务模型与字段设计，不涉逆向、不复制实现。
