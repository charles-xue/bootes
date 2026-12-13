# 订阅账号反代网关 — 合规边界与使用须知

> ⚠️ **重要：本文不是法律意见。使用前请自行评估并咨询专业人士。**

Bootes 提供一套**标准 OAuth 2.0 授权码 + PKCE** 的反代网关框架，用于把「用户自己合法持有并显式授权」的 AI 订阅账号，以统一网关形式转发请求、计量与限额。

## 我们做了什么 / 不做什么

**协议层（本项目实现）**
- 标准 OAuth 2.0 授权码流程 + PKCE S256（RFC 6749 / RFC 7636）。
- 用户到服务方官方授权页登录并**显式同意**后，服务端才拿到授权码换取 token。
- token 加密落库（AES-256-GCM），明文只经内部转发使用，管理接口不回传。
- 网关 API Key 鉴权、额度扣减、用量审计、失败冷却。

**明确不做**
- ❌ 逆向客户端协议、伪造客户端指纹、绕过风控或限流。
- ❌ 破解/劫持他人会话、存储用户密码、批量养号。
- ❌ 绕过上游的付费墙或配额限制。
- ❌ 未经账号持有人明确授权而使用其订阅额度。

## 真实风险（务必知情）

1. **上游服务条款（ToS）**：多数 AI 订阅服务（如 OpenAI ChatGPT Plus、Anthropic Claude Pro）的条款**禁止把订阅账号的配额通过 API 转售或共享给第三方**。竞品 sub2api 的 README 也明确写着：「使用本项目可能违反 Anthropic 等上游服务条款，风险由用户自行承担」。
2. **账号风险**：一旦被上游检测到异常使用，可能导致订阅账号被限制或封禁。
3. **合规义务**：在中国境内对外提供生成式 AI 服务，涉及备案、内容安全、实名、日志留存、税务等义务。本项目**不包含**这些能力。
4. **许可边界**：`vendor/sub2api*` 等竞品源码仅用于研究业务模型，**未复制其代码**；其许可证（LGPL / 无声明）义务需另行遵守。

## 正当用途建议

- 个人或团队内部：把**自己持有的账号**通过官方允许的方式聚合使用，且不违反上游条款。
- 上游官方提供 OAuth 应用与 API 分发的场景（例如自建 OAuth Client 的 Gemini AI Studio）。
- 学习与研究 OAuth / 网关架构。

## 默认关闭

- 未配置 `OAUTH_CLIENT_ID/SECRET` 且未开启 `OAUTH_MOCK` 时，网关不产生任何 token。
- 账号池为空时，`/v1/*` 返回「无可用上游账号」，不会转发任何请求。
- 生产请务必配置 `RELAY_TOKEN_SECRET` 与 `GATEWAY_KEY_SECRET` 强随机值，否则 token 无法跨重启解密。

## 配置

| 变量 | 说明 |
|------|------|
| `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` | 你在服务方注册的 OAuth 应用凭据 |
| `OAUTH_AUTHORIZE_URL` / `OAUTH_TOKEN_URL` | 官方授权端点与 token 端点 |
| `OAUTH_REDIRECT_URI` | 回调地址，需与 OAuth 应用登记一致，指向本站 `/oauth/callback` |
| `OAUTH_SCOPES` | 授权范围，空格分隔 |
| `OAUTH_MOCK` | `true` 时无需真实凭据即可验证流程（仅本地） |
| `RELAY_TOKEN_SECRET` | token 加密主密钥（生产必填强随机串） |
| `GATEWAY_KEY_SECRET` | 网关 key HMAC 密钥（生产必填强随机串） |
| `RELAY_DB_PATH` | 反代数据库路径，默认 `apps/data/relay.db` |
| `RELAY_TIMEOUT_MS` | 上游转发超时，默认 60000 |

## 接口概览

- 管理（管理员）：`/api/relay-admin/status`、`/oauth/authorize-url`、`/accounts`、`/keys`、`/usage`
- OAuth 回调（公开，state 防 CSRF）：`/oauth/callback?code=...&state=...`
- 网关（网关 key 鉴权）：`/v1/models`、`/v1/chat/completions`（支持 `X-Relay-Platform` 指定平台）
