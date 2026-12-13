# vendor/ — 上游第三方源码（只读）

与 Polaris 的 `vendor/vnpy/` 语义一致：本目录存放上游第三方源码，默认**只读**、不改、不提交对上游的改动。

- `one-api/`：justsong/one-api —— LLM API 中转/分发服务。原仓库已是嵌套 git，本项目中其 `.git` 已改名为 `.git.bak-nested` 作为普通源码目录入库。
  - 实际部署用的是官方镜像 `justsong/one-api:latest`（见 `docker-compose.yml`），此目录是源码存档，供二次开发/定制参考。
  - 若需改动上游代码，请在 fork 中进行，不要直接改这里。

自研代码统一放 `apps/`（当前为 `apps/redeem/` 兑换系统）。

## 竞品源码 + 参考档案（全部只读）

2026-12-13 网络恢复后，以下竞品均已 `git clone --depth 1` 拉取真实源码到各自 `source/` 子目录（`.git` 已移除作为普通源码存档），并配 `REFERENCE.md` 记录来源、许可证、可借鉴业务点与合规义务。**只借鉴业务设计，不复制代码**（尤其注意 AGPL/LGPL/无 LICENSE 的义务）。

| 目录 | 项目 | 许可证 | 定位 | 源码 | 档案 |
|---|---|---|---|---|---|
| `one-api/` | songquanpeng/one-api | MIT | 中转底座（bootes 实际使用） | 源码存档 | `REFERENCE.md` |
| `new-api/` | QuantumNous/new-api | **AGPL-3.0** | 插件化商业增强网关 | `source/` (2880 文件) | `REFERENCE.md` |
| `one-hub/` | MartialBE/one-hub | MIT 系 | 统计/运维/商业化增强 | `source/` (790 文件) | `REFERENCE.md` |
| `sub2api/` | Wei-Shaw/sub2api | **LGPL-3.0** | 订阅额度分发网关 | `source/` (4992 文件) | `REFERENCE.md` |
| `sub2api-relay/` | AuuCoder/sub2api-relay | **无 LICENSE** | ⭐ 与 bootes 业务几乎重合的「发卡+兑换+额度+审计」全栈站 | `source/` (40 文件) | `REFERENCE.md` |
| `newapi-subscription-redeemer/` | hl128k/newapi-subscription-redeemer | MIT | 兑换码→订阅激活桥接（三态状态机） | `source/` (19 文件) | `REFERENCE.md` |
| `newapi-batch-redeem/` | q1085909155/newapi-batch-redeem | Apache-2.0 | 批量兑换码 CLI（频率控制/结果报告） | `source/` (6 文件) | `REFERENCE.md` |

> 每个 `REFERENCE.md` 记录了「值得借鉴的点（按对 bootes 的价值排序）」，是忒修斯式迭代的输入。其中 `sub2api-relay` 的数据模型（Template/Order/Cdk/UsageRecord/SiteSettings）对业务迭代价值最高。
>
> **`DEEP-DIVE.md`** 是逐源码研读后的**跨竞品深度对比**：业务链覆盖矩阵、套餐/订单/用量/子Key 模型差异、状态机对比，以及哪些已吸收、哪些属业务决策/架构边界（附理由）。"吃透竞品"从这份文档开始。

