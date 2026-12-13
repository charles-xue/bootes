# NewAPI Subscription Redeemer —— 竞品策略借鉴笔记

> **说明**：本目录只保留**业务策略分析**，竞品源码已剥离（源码含上游凭证、且只读不参与运行）。来源 https://github.com/hl128k/newapi-subscription-redeemer ，**MIT 许可证**（可借鉴、义务轻）。
> 以下均为可借鉴的业务设计思路，不含竞品代码。

## 定位

独立的一次性兑换码桥接服务：本地 SQLite 维护兑换码表，用户凭码激活 newapi 里的**订阅套餐**（通过 newapi 管理员接口绑定），不修改 newapi 官方兑换码语义。Go 单二进制 + 嵌入 Web UI。

## 值得借鉴的业务点（按对 bootes 的价值排序）

1. **`active -> pending -> used` 三态状态机**：兑换先「核对」再「确认激活」，pending 中间态降低重复激活风险。
   → bootes 兑换是同步扣卡 → 充值，无 pending 预校验态；多步/人工发货场景可借鉴此状态机。
2. **核对时校验下游用户邮箱**：激活前拿用户邮箱去 newapi 核对存在性，避免给无效账号发货。
   → bootes 的 `account_email` 由用户自填、注册不验证（见越权修复），可在充值前加「邮箱存在性核对」降低无效发货。
3. **按来源 IP 限流 + 连续失败锁定**：核对接口 IP 限流；用户 ID/邮箱连续核对失败写库临时锁定，防放大请求与撞库。
   → bootes 有全局 IP 固定窗口限流，但无「按账号连续失败锁定」，可作为账号安全增强点。
4. **操作审计日志**：发码、状态变更、兑换成功/失败全记录。
   → bootes 有 order_events，可对齐覆盖卡密生命周期事件。
5. **CLI + HTTP 双入口**：CLI 创建/查询/兑换/停用，运维无需开浏览器。
   → bootes 目前只有 HTTP 管理接口，可补一个 CLI 运维脚本。

## API 面

用户：核对（preview）+ 确认激活；管理员：发码/查询/停用（统一入口前缀）+ 网页；下游：`POST /api/subscription/admin/bind`、`POST /api/subscription/admin/users/:id/subscriptions`。

## 技术栈

Go + SQLite；Docker 多阶段构建（scratch 运行镜像）；Web UI 嵌入二进制。

## 合规提醒

MIT 许可，借鉴需保留署名（若直接 copying 代码）。本项目只吸收业务设计，不复制。
