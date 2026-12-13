'use strict';

// OAuth 2.0 授权码 + PKCE (RFC 6749 / RFC 7636) 核心协议实现。
// 只实现标准协议流程，不复制任何竞品代码；密钥与 client 凭据只从 env 读。
//
// 设计边界（合规）：
//   - 只走正规授权码流程：用户到服务方官方授权页登录并显式同意，回调拿 code 换 token。
//   - 不逆向客户端、不破解会话、不绕过风控、不碰用户密码。
//   - refresh_token 由服务端代持刷新；是否可用于 API 调用取决于上游服务条款，
//     本项目不对 ToS 合规做任何承诺，详见 docs/RELAY-COMPLIANCE.md。
//
// 无凭据时进入 mock 模式：确定性生成授权 URL 与 token，便于本地验证全流程。

const crypto = require('crypto');

function configFromEnv() {
  return {
    clientId: process.env.OAUTH_CLIENT_ID || '',
    clientSecret: process.env.OAUTH_CLIENT_SECRET || '',
    authorizeUrl: process.env.OAUTH_AUTHORIZE_URL || '',
    tokenUrl: process.env.OAUTH_TOKEN_URL || '',
    redirectUri: process.env.OAUTH_REDIRECT_URI || '',
    scopes: (process.env.OAUTH_SCOPES || 'openid profile offline_access').split(/\s+/).filter(Boolean),
    timeoutMs: Number(process.env.OAUTH_TIMEOUT_MS) || 8000
  };
}

function isConfigured() {
  const c = configFromEnv();
  return Boolean(c.clientId && c.authorizeUrl && c.tokenUrl && c.redirectUri);
}

function isMock() {
  return !isConfigured() && String(process.env.OAUTH_MOCK || '').toLowerCase() === 'true';
}

function randomUrlSafe(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

// PKCE S256：code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))
function generatePkce() {
  const verifier = randomUrlSafe(32); // 43 chars, 满足 verifier 长度要求
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge, method: 'S256' };
}

function generateState() {
  return randomUrlSafe(24);
}

function buildAuthorizeUrl({ state, codeChallenge, scopes }) {
  const c = configFromEnv();
  if (!c.clientId || !c.authorizeUrl || !c.redirectUri) {
    throw new Error('OAuth 未配置：需要 OAUTH_CLIENT_ID / OAUTH_AUTHORIZE_URL / OAUTH_REDIRECT_URI');
  }
  const url = new URL(c.authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', c.clientId);
  url.searchParams.set('redirect_uri', c.redirectUri);
  url.searchParams.set('scope', (scopes || c.scopes).join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

// 用授权码换 token。PKCE 下 client_secret 可选（public client 可为空）。
async function exchangeCode({ code, codeVerifier }) {
  if (!code || !codeVerifier) throw new Error('缺少授权码或 code_verifier');
  const c = configFromEnv();
  if (isMock()) {
    return {
      access_token: `mock-access-${randomUrlSafe(8)}`,
      refresh_token: `mock-refresh-${randomUrlSafe(8)}`,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: c.scopes.join(' ')
    };
  }
  if (!c.tokenUrl) throw new Error('OAUTH_TOKEN_URL 未配置');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: c.redirectUri,
    client_id: c.clientId,
    code_verifier: codeVerifier
  });
  if (c.clientSecret) body.set('client_secret', c.clientSecret);
  return await postToken(body, c);
}

// 用 refresh_token 换新的 access_token。
async function refreshToken(refreshTokenValue) {
  if (!refreshTokenValue) throw new Error('缺少 refresh_token');
  const c = configFromEnv();
  if (isMock()) {
    return {
      access_token: `mock-access-${randomUrlSafe(8)}`,
      refresh_token: refreshTokenValue, // mock 下保持同一个 refresh token
      token_type: 'Bearer',
      expires_in: 3600
    };
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshTokenValue,
    client_id: c.clientId
  });
  if (c.clientSecret) body.set('client_secret', c.clientSecret);
  return await postToken(body, c);
}

async function postToken(body, c) {
  const response = await fetch(c.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(c.timeoutMs)
  });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); }
  catch (error) { throw new Error('OAuth token 端点响应不是 JSON'); }
  if (!response.ok || payload.error) {
    throw new Error(payload.error_description || payload.error || `OAuth token 端点返回 ${response.status}`);
  }
  return payload;
}

// 计算 token 过期时间戳（毫秒），预留 skew 秒避免临界过期。
function expiresAtMs(expiresIn, skewSec = 60) {
  const seconds = Number(expiresIn) || 3600;
  return Date.now() + Math.max(0, seconds - skewSec) * 1000;
}

function needsRefresh(expiresAt, bufferMs = 5 * 60_000) {
  if (!expiresAt) return true;
  return Number(expiresAt) - Date.now() <= bufferMs;
}

module.exports = {
  configFromEnv, isConfigured, isMock,
  randomUrlSafe, generatePkce, generateState, buildAuthorizeUrl,
  exchangeCode, refreshToken, expiresAtMs, needsRefresh
};
