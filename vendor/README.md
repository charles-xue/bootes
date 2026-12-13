# vendor/ — 上游第三方源码（只读）

与 Polaris 的 `vendor/vnpy/` 语义一致：本目录存放上游第三方源码，默认**只读**、不改、不提交对上游的改动。

- `one-api/`：justsong/one-api —— LLM API 中转/分发服务。原仓库已是嵌套 git，本项目中其 `.git` 已改名为 `.git.bak-nested` 作为普通源码目录入库。
  - 实际部署用的是官方镜像 `justsong/one-api:latest`（见 `docker-compose.yml`），此目录是源码存档，供二次开发/定制参考。
  - 若需改动上游代码，请在 fork 中进行，不要直接改这里。

自研代码统一放 `apps/`（当前为 `apps/redeem/` 兑换系统）。

## 竞品参考

- `one-api/`：保留源码存档（bootes 实际部署的中转底座，MIT），见其 `REFERENCE.md`。
- **其余竞品的源码已剥离**——源码只读、不参与构建部署，且其中含上游硬编码的 OAuth 客户端凭证，会被 GitHub 推送保护拦截。借鉴而来的**业务策略分析**统一移至 [`docs/strategy/`](../docs/strategy/)，按项目只保留"业务模型、不复制代码"。
- **`DEEP-DIVE.md`**：逐源码研读后的跨竞品深度对比（业务链覆盖矩阵、套餐/订单/用量/子Key 模型差异、状态机对比、已吸收 vs 业务决策边界）。"吃透竞品"从这份文档开始。

