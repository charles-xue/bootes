# vendor/ — 上游第三方源码（只读）

与 Polaris 的 `vendor/vnpy/` 语义一致：本目录存放上游第三方源码，默认**只读**、不改、不提交对上游的改动。

- `one-api/`：justsong/one-api —— LLM API 中转/分发服务。原仓库已是嵌套 git，本项目中其 `.git` 已改名为 `.git.bak-nested` 作为普通源码目录入库。
  - 实际部署用的是官方镜像 `justsong/one-api:latest`（见 `docker-compose.yml`），此目录是源码存档，供二次开发/定制参考。
  - 若需改动上游代码，请在 fork 中进行，不要直接改这里。

自研代码统一放 `apps/`（当前为 `apps/redeem/` 兑换系统）。

## 竞品参考档案（只读，非源码）

以下目录是**竞品资料快照**（README 要点 + 架构分析），不是完整源码 clone——本机 shell 网络被代理拦截，无法 `git clone`，故通过 GitHub 工具通道抓取原始 README 后整理。每份档案标注来源、许可证与可借鉴点，供「忒修斯式迭代」参考。**只借鉴设计思路，不复制代码**（尤其注意 AGPL/LGPL 的开源义务）。

| 目录 | 项目 | 许可证 | 定位 | 档案 |
|---|---|---|---|---|
| `one-api/` | songquanpeng/one-api | MIT | 中转底座（bootes 实际使用） | `REFERENCE.md` |
| `new-api/` | QuantumNous/new-api | **AGPL-3.0** | 插件化商业增强网关 | `REFERENCE.md` |
| `one-hub/` | MartialBE/one-hub | MIT 系 | 统计/运维/商业化增强 | `REFERENCE.md` |
| `sub2api/` | Wei-Shaw/sub2api | **LGPL-3.0** | 订阅额度分发网关 | `REFERENCE.md` |

> 各自 `REFERENCE.md` 记录了「值得借鉴的点（按对 bootes 的价值排序）」，是下一轮迭代的输入。

