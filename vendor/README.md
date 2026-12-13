# vendor/ — 上游第三方源码（只读）

与 Polaris 的 `vendor/vnpy/` 语义一致：本目录存放上游第三方源码，默认**只读**、不改、不提交对上游的改动。

- `one-api/`：justsong/one-api —— LLM API 中转/分发服务。原仓库已是嵌套 git，本项目中其 `.git` 已改名为 `.git.bak-nested` 作为普通源码目录入库。
  - 实际部署用的是官方镜像 `justsong/one-api:latest`（见 `docker-compose.yml`），此目录是源码存档，供二次开发/定制参考。
  - 若需改动上游代码，请在 fork 中进行，不要直接改这里。

自研代码统一放 `apps/`（当前为 `apps/redeem/` 兑换系统）。
