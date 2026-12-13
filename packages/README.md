# packages/ — 可复用库占位

按 Polaris Monorepo 约定预留：被多个 app 复用的共享库放这里。

Bootes 当前是自研 `apps/redeem/`（Node.js）+ 第三方 `vendor/one-api/` + Docker 编排的组合，尚无跨服务共享代码。若日后抽出公共库（如统一的卡密校验、签名工具），放本目录并在 `docs/` 说明引用方式。
