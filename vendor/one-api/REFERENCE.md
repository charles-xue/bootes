# One API —— 竞品参考档案（只读）

> **性质**：通过 GitHub 工具通道抓取的**资料快照**，非完整源码 clone。
> **来源**：https://github.com/songquanpeng/one-api
> **抓取日期**：2026-12-13
> **许可证**：**MIT**（许可证义务轻，可商用）。
> **本地现状**：`vendor/one-api/` 已有 595 个源码文件存档，实际部署用官方镜像 `justsong/one-api:latest`。

## 定位

中文圈 AI API 中转的「老祖宗」：单可执行文件 + Docker 一键部署，后台管理直观，中文资料多，二开项目极多（市面约 80% 商业中转底层基于它）。约 37k Star，MIT。

## 核心能力（成熟的中转底座）

- 统一的 OpenAI `/v1` 接口格式访问所有大模型。
- 渠道负载均衡、故障自动切换、重试。
- 自定义 token 计费倍率、额度管控。
- 多用户令牌、调用日志、**充值兑换**、分组渠道管理。
- 完整支持绘图、语音、函数调用、流式 SSE。
- 默认 SQLite，可选 MySQL；多机部署建议 Redis。

## 与 bootes 的直接关联

bootes 的 **API 中转层就是 one-api**（官方镜像部署）。因此：
1. `vendor/one-api/` 是**实际使用中转的源码参考**，价值高于其他竞品——要定制中转行为（如新增供应商、改计费），改的是它的 fork，而非 redeem 系统。
2. 兑换系统与 one-api 的接口边界：redeem 的 `oneapi` 充值通道（见 `services/recharge.js`）通过 HTTP 调 one-api 的 API 完成发额，变量可插值 `{{email}}` `{{plan}}` 等。
3. one-api 已内置「充值兑换」能力，与自研 redeem 存在**功能重叠**——需要明确定位分工（见迭代清单）。

## 迭代参考点

- one-api 已成熟的部分（渠道/倍率/令牌/日志）不必重复造轮子，bootes 应聚焦「发卡 → 兑换 → 发货」这段 one-api 不覆盖的商业链路。
- 其 MIT 许可证友好，如需改造中转层，可基于此 fork（注意 one-hub/new-api 的数据库与之不兼容）。

## 选型提醒

one-api 最近推送较少（更新频率明显低于 new-api），追新模型接口时 new-api 更合适；但新 API 是 AGPL-3.0，商用需注意开源义务。
