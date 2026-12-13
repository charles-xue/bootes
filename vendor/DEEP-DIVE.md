# 竞品深度对比（吃透版）

> 本文不是 README 摘要，而是逐个读源码的业务模型、状态机、核心算法后形成的**跨竞品对比**，
> 用于回答两个问题：①同类产品在业务上到底怎么做的；② Bootes 该吸收什么、不该吸收什么。
> 各项目的来源/许可证/单点档案见 `README.md` 与各自 `REFERENCE.md`。**只借鉴业务设计，不复制代码**。

## 一、七家竞品在业务链条上的定位

把「AI 服务中转站」的业务链拆成 7 环，看各家覆盖到哪：

| 业务环 | one-api | new-api | one-hub | sub2api | sub2api-relay | subscription-redeemer | batch-redeem | **Bootes** |
|---|---|---|---|---|---|---|---|---|
| ① 网关分发（令牌/模型/限流） | ✅ 底座 | ✅ | ✅ | ✅ | 借用上游 | — | — | ✅ 用 one-api |
| ② 发卡/卡密库存 | — | 部分 | — | ✅ | ✅ 核心 | ✅ 消费端 | ✅ 批量兑换 | ✅ 自研 |
| ③ 兑换/激活 | — | ✅ 兑换码 | ✅ 兑换码 | ✅ | ✅ 核心 | ✅ 核心 | ✅ 核心 | ✅ 自研 |
| ④ 支付收款 | — | ✅ 多通道 | ✅ 4 网关 | ✅ 多供应商 | ✅ 审核+mock | — | — | ✅ 独角数卡 + 支付宝 |
| ⑤ 套餐/订阅模板 | — | ✅ 订阅 | 部分 | ✅ 强 | ✅ 核心 | ✅ 消费 | — | ✅ 新增 plans |
| ⑥ 额度/子Key/限时 | 令牌级 | ✅ 订阅级 | 令牌级 | ✅ 强 | ✅ 主子Key+限额 | ✅ | — | ✅ 新增子Key |
| ⑦ 用量/成本/毛利 | 日志 | ✅ 配额预警 | ✅ 统计 | ✅ 审计 | ✅ 核心记录 | — | 结果报告 | ✅ 回拉+明细 |

结论：**Bootes 用「one-api 做网关 + 自研兑换 + 独角数卡收款」的拼装式架构，业务覆盖已接近 sub2api-relay 这种一体化站**。竞品的差异化不在"有没有"，而在"做得有多细"。

## 二、业务模型对比（读 types/schema 后的关键差异）

### 2.1 套餐模型：从"扁平卡密"到"模板驱动"

- **sub2api-relay `Template`**（最完整）：`durationDays / rpm / concurrentSessions / dailyQuotaUsd / weeklyQuotaUsd / monthlyQuotaUsd / totalQuotaUsd / dailyResetMode(fixed|rolling) / dailyResetTime / providerGroup / allowNewPurchase / allowRecharge / hideGroupInfo`。
- **sub2api `SubscriptionPlan`**（ent schema）：强调订阅周期 + 分组绑定 + 供应商实例。
- **one-hub `pricing`**：按模型/倍率的动态定价，而非固定套餐。
- **Bootes 原有**：卡密只有 `type / productName / price` 扁平字段，无法表达"日限/月限/并发/重置模式"。

→ **本轮已吸收**：`business-store.plans` 已含 `duration_days / quota / daily_quota / monthly_quota / rpm / concurrent_sessions / allowed_models`，前台目录 + 后台 CRUD 已接通。`dailyResetMode` 与限额时间线（LimitHistorySnapshot）未做——因为真正执行限流的是 one-api 网关，其令牌模型只有 `remain_quota / expired_time / models`，没有日/周/月窗口字段，做了也无法生效（见第五节边界）。

### 2.2 订单模型：新购 vs 续费 + 折扣归因

- **sub2api-relay `Order`**：`mode(new_purchase|recharge_existing) / originalAmount / discountAmount / finalAmount / inviteCode / inviterCdkId / status(pending|submitted|paid|cancelled) / paymentChannel / adminNote`。
- **one-hub `Order`**：`trade_no / amount / order_amount / quota / fee / discount / status(pending|success|failed|closed)`，并有 `CloseUnfinishedOrder`（3 小时未支付自动关闭）。
- **sub2api `PaymentOrder`**：字段最丰富——`amount / payAmount / feeRate / bonusAmount / outTradeNo / providerInstanceId / providerSnapshot / refundAmount / refundReason / refundAt`，自带完整退款与供应商快照审计。

→ **Bootes 已吸收**：续费走 `channel='recharge'` 的订单（不重复发令牌）、邀请折扣走 `previewOrder`（原价/折扣/折后价/自邀请拒绝）。**未吸收**订单审核状态机与退款审计——支付在独角数卡/支付宝，退款由收款方负责，重复建一套状态机会产生双重真相源（业务决策，见第五节）。

### 2.3 用量模型：从"汇总"到"每次调用可审计"

- **sub2api-relay `UsageRecord`**（最细）：`model / statusCode / durationMs / ttfbMs / inputTokens / outputTokens / cacheReadInputTokens / cacheCreationInputTokens / totalTokens / costUsd / estimatedCostUsd / requestId / retryCount / costSource(actual|estimated)`。
- **one-api 日志**：`quota / token_name / model_name / prompt_tokens / completion_tokens`，管理员 `GET /api/log/?type=2` 可读。
- **new-api**：低余额提醒用 `ClaimWalletQuotaReminder` 的 **一次性闩锁**（Redis SetNX / 内存 LoadOrStore，恢复后 rearm），避免反复提醒。

→ **本轮已吸收**：`usage-sync` 从 one-api 回拉日志写入 `usage_detail`（log_id 去重、按 user 归属），`GET /api/usage-detail/detail` 支持 model/status 筛选与分页，`/summary` 按模型汇总；用户中心展示明细卡。成本经 `COST_PER_QUOTA_CENTS` 折算进毛利看板。`ttfbMs / retryCount / costSource` 上游日志不提供，故不做（无数据源）。

### 2.4 子 Key：一个账号多设备安全分发

- **sub2api-relay `ApiKey`**：主 Key 下多个子 Key，各自 `limit5hUsd / limitDailyUsd / limitWeeklyUsd / limitMonthlyUsd / limitTotalUsd / limitConcurrentSessions / providerGroup / canLoginWebUi`，可启停、改名、删除，主 Key 不可编辑。
- **one-api 令牌**：`remain_quota / expired_time / models / subnet / status(1启用2禁用3过期4耗尽)`，支持 `POST/PUT/DELETE /api/token/`，`PUT ?status_only=1` 只改状态不覆盖额度。

→ **本轮已吸收**：`subkey-store` + `/api/subkeys`——用户在自己已发放主令牌下建子 Key，设额度上限/模型白名单/有效期，`POST .../status` 启停、`DELETE` 删除，底层用 one-api 的创建/status_only/删除接口。**额度预算**限制所有 active 子 Key 之和 ≤ 主令牌额度，防"一卡多开"放大用量。
→ **未吸收**：5h/日/周/月**时间窗口限额**——one-api 令牌模型无这些字段，`createToken` 传了也不会执行。这是网关能力边界，不是 redeem 层能补的。

## 三、状态机对比

| 场景 | sub2api-relay | one-hub | Bootes |
|---|---|---|---|
| 订单 | pending → submitted → paid / cancelled（管理员 confirm/cancel，mock 自动支付） | pending → success / failed / closed（3h 超时关单） | 卡密 verify → submit → channel 回调完成 / retry 失败退卡 |
| 兑换 | 模板允许新购/续费 → preview → 建单 → 支付 → fulfill | 兑换码 → 充额度 | verify → 原子领取 → 建单 → 自动发令牌 |
| 卡密生命周期 | 激活→有效期→用量累计→续费历史（limitHistory 时间线） | — | issued/failed → 续费更新，无可视化时间线 |

Bootes 的"幂等领取 + 失败退卡 + 僵尸单回收"在竞品里对应 one-hub 的关单和 sub2api 的 `IdempotencyRecord`（scope + key hash + request fingerprint + locked_until）——这是各家都重视的**交易可靠性**基础，Bootes 已具备。

## 四、本轮（吃透竞品后）新吸收的业务点

| 业务点 | 来源竞品 | 落地文件 | 端到端接通 |
|---|---|---|---|
| 子 Key 分发（额度预算/白名单/启停/删除） | sub2api-relay ApiKey | `services/subkey-store.js`、`routes/subkeys.js`、`oneapi-client` 增 setTokenStatus/deleteToken | account.html 子 Key 面板 |
| 用量明细透明化（model/status 筛选、按模型汇总） | sub2api-relay UsageRecord/recent-usage | `usage-sync` 增 usage_detail + listDetail/summaryByModel、`routes/usage-detail.js` | account.html 用量明细卡 |
| 邀请折扣下单（折后价预览、自邀请拒绝、后台配置） | sub2api-relay SiteSettings.inviteDiscountPercent + buildOrderPreview | `business-store.previewOrder`、`routes/business` /order/preview | index.html 邀请码预览 + admin 配置 |

全量测试从 90 → **126 全绿**；每个新增 API 均 HTTP 冒烟验证鉴权与返回。

## 五、判断为"业务决策 / 架构边界"而非"未完成迭代"的点

1. **订单审核流**：收款在独角数卡 + 支付宝（并行会话已接），引入 pending→submitted→paid 审核会与收款方状态产生双重真相源。除非整体替换收款系统，否则不做。
2. **退款审计链（sub2api PaymentOrder 的 refund 字段）**：退款由收款方处理，redeem 层只做"退卡"（卡密回滚），职责边界清晰。
3. **日/周/月限额与 RPM/并发**：执行主体是网关。one-api 令牌模型无这些字段；要支持需 fork 网关（new-api 有 subscription_reset_task 做周期重置，但那是替换网关的方案）。redem 层做字段无法生效。
4. **ttfbMs/retryCount/costSource 明细**：one-api `GET /api/log/` 不返回这些字段，无数据源，不做。
5. **公告系统（sub2api announcement）/TLS 指纹 profiles**：与"发卡兑换"主营链弱相关，且偏网关运维，优先级低于核心交易闭环。

## 六、合规提醒

- **AGPL-3.0**（new-api）、**LGPL-3.0**（sub2api）：若直接复制其代码会触发开源义务；本项目只吸收业务模型。
- **无 LICENSE**（sub2api-relay）：保留所有权利，**禁止复制代码**，仅参考字段设计与业务点。
- one-api(MIT)、subscription-redeemer(MIT)、batch-redeem(Apache-2.0)：许可宽松，但仍只借鉴不复制。
