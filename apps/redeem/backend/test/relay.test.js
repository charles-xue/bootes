'use strict';

// 反代模块测试：PKCE 向量、state 防重放、token 加密、账号调度、网关 key 鉴权与额度。
// 用临时 DB + mock 模式，隔离真实账号与密钥。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-relay-'));
process.env.RELAY_DB_PATH = path.join(tmp, 'relay.db');
process.env.RELAY_TOKEN_SECRET = 'relay-test-secret-key-1234567890';
process.env.GATEWAY_KEY_SECRET = 'gateway-test-secret-key';
process.env.OAUTH_MOCK = 'true';
process.env.OAUTH_CLIENT_ID = 'test-client';
process.env.OAUTH_AUTHORIZE_URL = 'https://auth.example.com/authorize';
process.env.OAUTH_TOKEN_URL = 'https://auth.example.com/token';
process.env.OAUTH_REDIRECT_URI = 'https://example.com/oauth/callback';

const oauth = require('../services/oauth-core');
const relay = require('../services/relay-store');
const gateway = require('../services/relay-gateway');
relay.initDatabase();

// RFC 7636 标准测试向量
test('PKCE S256 与 RFC 7636 向量一致', () => {
  // 向量：verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
  // challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  assert.equal(challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  // 我们生成的 verifier 满足 S256 关系
  const generated = oauth.generatePkce();
  const recomputed = crypto.createHash('sha256').update(generated.verifier, 'ascii').digest('base64url');
  assert.equal(recomputed, generated.challenge);
  assert.equal(generated.method, 'S256');
});

test('授权 URL 带齐 PKCE/state/redirect 参数', () => {
  const pkce = oauth.generatePkce();
  const state = oauth.generateState();
  const url = new URL(oauth.buildAuthorizeUrl({ state, codeChallenge: pkce.challenge }));
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('state'), state);
  assert.equal(url.searchParams.get('code_challenge'), pkce.challenge);
  assert.ok(url.searchParams.get('redirect_uri'));
});

test('state 一次性消费：第二次消费返回 null（防 CSRF 重放）', () => {
  const state = oauth.generateState();
  relay.saveAuthSession({ state, codeVerifier: 'verifier-abc', platform: 'openai' });
  const first = relay.consumeAuthSession(state);
  assert.ok(first);
  assert.equal(first.code_verifier, 'verifier-abc');
  assert.equal(relay.consumeAuthSession(state), null);
});

test('token 加密落库：明文不出现在库里，解密可取回', () => {
  const id = relay.upsertAccount({
    name: 'test-account', platform: 'openai', baseUrl: 'https://api.example.com',
    accessToken: 'SUPER-SECRET-TOKEN-123', refreshToken: 'REFRESH-SECRET-456',
    models: 'gpt-4o,gpt-4o-mini', priority: 50
  });
  const raw = relay.db.prepare('SELECT access_token_enc FROM relay_accounts WHERE id=?').get(id);
  assert.ok(!raw.access_token_enc.includes('SUPER-SECRET-TOKEN'));
  const tokens = relay.getAccessToken(id);
  assert.equal(tokens.accessToken, 'SUPER-SECRET-TOKEN-123');
  assert.equal(tokens.refreshToken, 'REFRESH-SECRET-456');
  const safe = relay.getAccount(id);
  assert.equal(safe.accessToken, undefined); // 管理接口不回传明文
  assert.equal(safe.hasAccessToken, true);
});

test('账号调度：按平台+模型匹配、优先级优先', () => {
  relay.upsertAccount({
    name: 'low', platform: 'openai', baseUrl: 'https://a', accessToken: 'x',
    models: 'gpt-4o', priority: 10
  });
  const highId = relay.upsertAccount({
    name: 'high', platform: 'openai', baseUrl: 'https://b', accessToken: 'y',
    models: 'gpt-4o,gpt-4o-mini', priority: 90
  });
  const picked = relay.pickAccount({ platform: 'openai', model: 'gpt-4o' });
  assert.equal(picked.id, highId);
  const otherPlatform = relay.pickAccount({ platform: 'anthropic', model: 'gpt-4o' });
  assert.equal(otherPlatform, null);
});

test('失败冷却：连续失败后账号暂时不可用', () => {
  const id = relay.upsertAccount({
    name: 'flaky', platform: 'anthropic', baseUrl: 'https://c', accessToken: 'z',
    models: 'claude-*', priority: 100
  });
  relay.markFailure(id, 10, 2);
  assert.ok(relay.pickAccount({ platform: 'anthropic', model: 'claude-3' })); // 1 次失败仍可用
  relay.markFailure(id, 10, 2);
  assert.equal(relay.pickAccount({ platform: 'anthropic', model: 'claude-3' }), null); // 冷却中
});

test('网关 key：额度扣减与用尽拒绝', () => {
  const created = relay.createGatewayKey({ userId: 7, name: 'test', quota: 2 });
  assert.equal(relay.resolveGatewayKey(created.key).user_id, 7);
  assert.equal(relay.consumeGatewayKey(created.id, 1).ok, true);
  assert.equal(relay.consumeGatewayKey(created.id, 1).ok, true);
  assert.equal(relay.consumeGatewayKey(created.id, 1).ok, false); // 用尽
  relay.refundGatewayKey(created.id, 1);
  assert.equal(relay.consumeGatewayKey(created.id, 1).ok, true); // 退还后可再用
});

test('网关 key：错误 key 无法解析', () => {
  assert.equal(relay.resolveGatewayKey('bk-wrong-key'), null);
});

test('模型列表聚合：去重且 OpenAI 兼容结构', () => {
  const models = gateway.listModels();
  assert.equal(models.object, 'list');
  assert.ok(models.data.length > 0);
  assert.ok(models.data.some((m) => m.id === 'gpt-4o'));
});

test('用量提取：标准响应与 SSE 流', () => {
  assert.deepEqual(gateway.extractUsage(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } })),
    { promptTokens: 10, completionTokens: 5 });
  const sse = 'data: {"choices":[]}\n\ndata: {"usage":{"prompt_tokens":20,"completion_tokens":8}}\n\ndata: [DONE]\n';
  assert.deepEqual(gateway.extractStreamUsage(sse), { promptTokens: 20, completionTokens: 8 });
});

test('认证头：按平台注入正确的上游 token 头', () => {
  assert.deepEqual(gateway.authHeaderFor('openai', 'tok'), { authorization: 'Bearer tok' });
  assert.equal(gateway.authHeaderFor('anthropic', 'tok')['x-api-key'], 'tok');
  assert.equal(gateway.authHeaderFor('gemini', 'tok')['x-goog-api-key'], 'tok');
});
