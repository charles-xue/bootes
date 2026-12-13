'use strict';

// 反代网关核心：鉴权 → 选上游账号 → token 刷新 → 转发 → 用量审计。
// 只做标准 HTTP 反向代理，不修改请求语义、不逆向客户端、不绕过风控。
//
// 合规边界见 docs/RELAY-COMPLIANCE.md：是否允许把订阅账号用于 API 分发，
// 完全取决于上游服务条款，本项目不做任何合规承诺，且默认关闭（无账号即无网关）。

const relay = require('./relay-store');
const oauth = require('./oauth-core');

const DEFAULT_TIMEOUT_MS = Number(process.env.RELAY_TIMEOUT_MS) || 60000;

// 获取可用 access_token：若临近过期且有 refresh_token，则自动刷新并落库。
async function ensureAccessToken(accountId, fetchImpl = fetch) {
  const tokens = relay.getAccessToken(accountId);
  if (!tokens) throw new Error('账号不存在');
  if (!tokens.accessToken) throw new Error('账号未配置 access_token');
  if (!oauth.needsRefresh(tokens.tokenExpiresAt) || !tokens.refreshToken) {
    return tokens.accessToken;
  }
  const refreshed = await oauth.refreshToken(tokens.refreshToken);
  relay.updateTokens(accountId, {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token || tokens.refreshToken,
    tokenExpiresAt: oauth.expiresAtMs(refreshed.expires_in)
  });
  return refreshed.access_token;
}

// 平台默认的认证头格式（正规 OAuth token 用法）。
function authHeaderFor(platform, accessToken) {
  if (platform === 'anthropic') return { 'x-api-key': accessToken, 'anthropic-version': '2023-06-01' };
  if (platform === 'gemini') return { 'x-goog-api-key': accessToken };
  return { authorization: `Bearer ${accessToken}` };
}

function joinUrl(baseUrl, path) {
  return String(baseUrl).replace(/\/+$/, '') + '/' + String(path).replace(/^\/+/, '');
}

// 转发请求：method/path/body 由调用方传入，headers 过滤掉逐跳头与入站鉴权头。
async function forward({ account, path, method, body, headers, fetchImpl = fetch }) {
  const accessToken = await ensureAccessToken(account.id, fetchImpl);
  const outgoing = { ...(headers || {}) };
  // 去掉 hop-by-hop 与客户端原始鉴权，注入上游 token。
  for (const h of ['host', 'connection', 'authorization', 'x-api-key', 'x-goog-api-key',
    'content-length', 'transfer-encoding', 'keep-alive', 'proxy-authorization']) {
    delete outgoing[h];
    delete outgoing[h.toLowerCase()];
  }
  Object.assign(outgoing, authHeaderFor(account.platform, accessToken));
  if (body !== undefined && !outgoing['content-type']) {
    outgoing['content-type'] = 'application/json';
  }
  const url = joinUrl(account.base_url || '', path);
  const response = await fetchImpl(url, {
    method,
    headers: outgoing,
    body: ['GET', 'HEAD'].includes(method) ? undefined : body,
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  });
  return response;
}

// 聚合上游 /v1/models：把各账号声明的 models 去重列出（正规 OpenAI 兼容结构）。
function listModels() {
  const accounts = relay.listAccounts().filter((a) => a.status === 'active');
  const seen = new Map();
  for (const acc of accounts) {
    for (const m of String(acc.models || '').split(/[,，;；\s]+/).filter(Boolean)) {
      if (!seen.has(m)) {
        seen.set(m, { id: m, object: 'model', owned_by: acc.platform, created: Math.floor(Date.now() / 1000) });
      }
    }
  }
  return { object: 'list', data: [...seen.values()] };
}

// 从请求体里提取模型名（chat/completions 的 model 字段），用于账号匹配。
function extractModel(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    return parsed && typeof parsed.model === 'string' ? parsed.model : null;
  } catch (error) {
    return null;
  }
}

// 解析 token 用量（尽力而为，不同上游结构不同；无法解析则记 0）。
function extractUsage(payloadText) {
  try {
    const p = JSON.parse(payloadText);
    const u = p.usage || {};
    return {
      promptTokens: Number(u.prompt_tokens || u.input_tokens || 0) || 0,
      completionTokens: Number(u.completion_tokens || u.output_tokens || 0) || 0
    };
  } catch (error) {
    return { promptTokens: 0, completionTokens: 0 };
  }
}

// 解析流式 SSE 中的 usage（若有），取最后一个 usage 事件。
function extractStreamUsage(text) {
  let result = { promptTokens: 0, completionTokens: 0 };
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    const parsed = extractUsage(data);
    if (parsed.promptTokens || parsed.completionTokens) result = parsed;
  }
  return result;
}

module.exports = {
  ensureAccessToken, authHeaderFor, joinUrl, forward,
  listModels, extractModel, extractUsage, extractStreamUsage,
  DEFAULT_TIMEOUT_MS
};
