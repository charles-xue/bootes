'use strict';

// 反代网关入口：OpenAI 兼容的 /v1 接口 + OAuth 回调。
// 鉴权用「网关 key」(Bearer bk-...)，与用户登录 session 体系分离。

const express = require('express');
const relay = require('../services/relay-store');
const oauth = require('../services/oauth-core');
const gateway = require('../services/relay-gateway');

module.exports = function createRelayGatewayRouter({ fetchImpl = fetch } = {}) {
  const router = express.Router();

  // 保留请求体原文（转发要字节级一致），单路由内解析，避免全局 json() 吞掉。
  const rawBody = express.text({ type: '*/*', limit: '16mb' });

  // ---------- OAuth 回调（公开，靠 state 防 CSRF） ----------
  router.get('/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`授权被拒绝: ${error}`);
    if (!code || !state) return res.status(400).send('缺少 code 或 state');

    const session = relay.consumeAuthSession(String(state));
    if (!session) return res.status(400).send('state 无效、已使用或已过期');

    try {
      const tokens = await oauth.exchangeCode({ code: String(code), codeVerifier: session.codeVerifier });
      const id = relay.upsertAccount({
        name: `oauth-${session.platform}-${String(code).slice(0, 8)}`,
        platform: session.platform,
        baseUrl: '', // baseUrl 由管理员后续按上游 API 地址补充
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        tokenExpiresAt: oauth.expiresAtMs(tokens.expires_in)
      });
      res.send(`授权成功，账号 #${id} 已入库。请回管理后台补充 base_url 与可用模型。`);
    } catch (err) {
      res.status(502).send(`换取 token 失败: ${err.message}`);
    }
  });

  // ---------- 网关 key 鉴权中间件 ----------
  function requireGatewayKey(req, res, next) {
    const auth = req.headers.authorization || '';
    const key = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!key) return res.status(401).json({ error: '缺少网关 API Key' });
    const record = relay.resolveGatewayKey(key);
    if (!record) return res.status(401).json({ error: '网关 API Key 无效或已停用' });
    req.gatewayKey = record;
    next();
  }

  // /models：挂载在 /v1 下，实际路径 /v1/models；返回账号池声明的模型列表
  router.get('/models', requireGatewayKey, (req, res) => {
    res.json(gateway.listModels());
  });

  // /chat/completions：挂载在 /v1 下，实际路径 /v1/chat/completions
  // 选账号 → 扣额度 → 转发 → 审计
  router.post('/chat/completions', requireGatewayKey, rawBody, async (req, res) => {
    const bodyText = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    const model = gateway.extractModel(bodyText);
    if (!model) return res.status(400).json({ error: '请求体缺少 model 字段' });

    // 平台匹配：请求路径统一 OpenAI 兼容，默认选 openai 平台账号；
    // 也可用 X-Relay-Platform 头显式指定（anthropic/gemini）。
    const platform = String(req.headers['x-relay-platform'] || 'openai');
    const account = relay.pickAccount({ platform, model });
    if (!account) {
      return res.status(503).json({ error: `没有可用的 ${platform} 上游账号（可能未配置或处于冷却）` });
    }

    // 先扣额度，转发失败则退还（保证不用白扣）
    const charged = relay.consumeGatewayKey(req.gatewayKey.id, 1);
    if (!charged.ok) return res.status(429).json({ error: charged.reason });

    const started = Date.now();
    try {
      const upstream = await gateway.forward({
        account, path: 'v1/chat/completions', method: 'POST',
        body: bodyText, headers: { 'content-type': 'application/json' }, fetchImpl
      });
      const responseText = await upstream.text();
      const usage = upstream.headers.get('content-type')?.includes('text/event-stream')
        ? gateway.extractStreamUsage(responseText)
        : gateway.extractUsage(responseText);

      relay.markUsed(account.id);
      relay.recordUsage({
        apiKeyId: req.gatewayKey.id, userId: req.gatewayKey.user_id, accountId: account.id,
        model, promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
        statusCode: upstream.status, latencyMs: Date.now() - started,
        costCents: 0
      });

      // 透传上游状态码与响应体；失败的 4xx/5xx 退还额度
      if (!upstream.ok) relay.refundGatewayKey(req.gatewayKey.id, 1);
      res.status(upstream.status);
      res.type(upstream.headers.get('content-type') || 'application/json');
      res.send(responseText);
    } catch (error) {
      relay.refundGatewayKey(req.gatewayKey.id, 1);
      relay.markFailure(account.id);
      relay.recordUsage({
        apiKeyId: req.gatewayKey.id, userId: req.gatewayKey.user_id, accountId: account.id,
        model, statusCode: 502, latencyMs: Date.now() - started, error: error.message
      });
      res.status(502).json({ error: `上游转发失败: ${error.message}` });
    }
  });

  return router;
};
