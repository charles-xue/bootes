# 竞品策略借鉴笔记

本目录沉淀从同类项目吸收的**业务模型与设计思路**，是 bootes「忒修斯式迭代」的输入。

## 为什么只有笔记、没有源码

早期曾把若干竞品源码拉到 `vendor/<name>/source/` 做只读研读，但源码里含上游硬编码的 OAuth 客户端凭证，会被 GitHub 推送保护拦截；且按项目约定 `vendor/` 只读、不参与构建与部署。因此已将竞品源码整体剥离，只保留这些**我们自己撰写的策略分析**——业务点照常沉淀，代码库不再背负上游源码与凭证。

> 原则：**只借鉴业务模型，不复制代码**。各笔记中的许可证信息（AGPL / LGPL / MIT / Apache-2.0 / 无 LICENSE）仍需遵守：本仓库不复制实现，仅吸收设计思路。

## 笔记索引（按对 bootes 的价值排序）

| 笔记 | 来源项目 | 许可证 | 核心价值 |
|---|---|---|---|
| [sub2api-relay.md](sub2api-relay.md) | AuuCoder/sub2api-relay | 无 LICENSE | ⭐ 业务几乎完全重合：套餐模板 / 邀请裂变 / 用量审计 / 充值续费的数据模型与订单状态机 |
| [sub2api.md](sub2api.md) | Wei-Shaw/sub2api | LGPL-3.0 | 订阅额度分发网关：token 级计费、粘性会话、并发与双维度限流、复合组隔离 |
| [new-api.md](new-api.md) | QuantumNous/new-api | AGPL-3.0 | 插件化架构（Provider/Request plugin）、计费与用量体系、会话安全 |
| [one-hub.md](one-hub.md) | MartialBE/one-hub | MIT 系 | 用户/管理员统计界面、分页排序、Prometheus/Uptime Kuma 监控、分组限流 |
| [subscription-redeemer.md](subscription-redeemer.md) | hl128k/newapi-subscription-redeemer | MIT | `active→pending→used` 三态兑换状态机、邮箱存在性核对、失败锁定、操作审计 |
| [batch-redeem.md](batch-redeem.md) | q1085909155/newapi-batch-redeem | Apache-2.0 | 批量兑换 + 频率控制 + 结果报告的运营工具思路 |

## 与已落地能力的关系

这些笔记里的业务点，相当一部分已吸收进自研兑换系统 `apps/redeem/`（如套餐模板、订阅续费、额度重置、试用场、本地化计费账本、用户门户）。逐源码研读的跨竞品对比见 [`vendor/DEEP-DIVE.md`](../../vendor/DEEP-DIVE.md)。后续迭代可直接参照本目录定位「竞品怎么做、bootes 还差什么」。
