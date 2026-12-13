'use strict';

// One API 管理员客户端：登录 -> 创建令牌 -> 返回 key。
// 全部凭证只来自环境变量，绝不入库、绝不经公开 API 透传。
// 未配置时给出清晰错误，兑换系统会据此降级为 mock，不会假装发货。

const DEFAULT_TIMEOUT_MS = 8000;

function configFromEnv() {
  return {
    baseUrl: (process.env.ONEAPI_BASE_URL || '').replace(/\/+$/, ''),
    username: process.env.ONEAPI_ADMIN_USER || 'root',
    password: process.env.ONEAPI_ADMIN_PASSWORD || '',
    // 可选：直接提供管理员 session cookie（sk-... 之外的 CMS 会话），跳过登录
    sessionCookie: process.env.ONEAPI_SESSION_COOKIE || '',
  };
}

function isConfigured() {
  const c = configFromEnv();
  return Boolean(c.baseUrl && (c.sessionCookie || c.password));
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(Number(process.env.ONEAPI_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS),
  });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = { raw: text.slice(0, 500) }; }
  return { ok: response.ok, status: response.status, payload, headers: response.headers };
}

// One API 登录：POST /api/user/login -> 成功时 Set-Cookie: session=...
async function login(cfg) {
  const { payload, ok } = await fetchJson(`${cfg.baseUrl}/api/user/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: cfg.username, password: cfg.password }),
  });
  // One API 无论成功失败都返回 200，用 success 字段判定
  if (!payload.success) {
    throw new Error(`One API 登录失败: ${payload.message || '凭证错误'}`);
  }
  // 尝试从常见字段拿 cookie；若响应体没给，则依赖 set-cookie（fetch 不暴露给 JS，
  // 因此推荐直接配置 ONEAPI_SESSION_COOKIE）。
  return payload.data?.cookie || payload.data?.session || null;
}

function cookieHeader(cfg, sessionFromLogin) {
  if (cfg.sessionCookie) {
    return cfg.sessionCookie.startsWith('session=')
      ? cfg.sessionCookie
      : `session=${cfg.sessionCookie}`;
  }
  if (sessionFromLogin) {
    return sessionFromLogin.startsWith('session=')
      ? sessionFromLogin
      : `session=${sessionFromLogin}`;
  }
  return '';
}

// 创建令牌：POST /api/token/
// body 字段来自 One API 的 model.Token（见 vendor/one-api/controller/token.go AddToken）
async function createToken({ name, remainQuota, expiredTime, models }) {
  const cfg = configFromEnv();
  if (!cfg.baseUrl) throw new Error('ONEAPI_BASE_URL 未配置');
  if (!cfg.sessionCookie && !cfg.password) {
    throw new Error('ONEAPI_SESSION_COOKIE 或 ONEAPI_ADMIN_PASSWORD 未配置');
  }

  let session = cfg.sessionCookie;
  if (!session) session = await login(cfg);
  const cookie = cookieHeader(cfg, session);
  if (!cookie) {
    throw new Error('无法获取 One API 管理员会话，请在 .env 设置 ONEAPI_SESSION_COOKIE');
  }

  const body = {
    name: String(name || 'redeem').slice(0, 50),
    remain_quota: Number(remainQuota) || 0,
    expired_time: Number(expiredTime) || -1,
    unlimited_quota: false,
  };
  if (models) body.models = String(models);

  const { payload } = await fetchJson(`${cfg.baseUrl}/api/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
  if (!payload.success || !payload.data?.key) {
    throw new Error(`One API 创建令牌失败: ${payload.message || '未知错误'}`);
  }
  return {
    key: payload.data.key,
    tokenId: payload.data.id,
    name: payload.data.name,
    remainQuota: payload.data.remain_quota,
  };
}

// 更新令牌额度/过期时间：PUT /api/token/（One API UpdateToken）。
// 用于「充值续费」——对已发放的令牌叠加额度或延长有效期，而不是再建一个新令牌。
// 注意 body 必须带全 name/remain_quota/expired_time/unlimited_quota/models，
// 否则 One API 会用零值覆盖已有字段（见 vendor/one-api/controller/token.go UpdateToken）。
async function updateToken({ id, name, remainQuota, expiredTime, unlimitedQuota, models }) {
  const cfg = configFromEnv();
  if (!cfg.baseUrl) throw new Error('ONEAPI_BASE_URL 未配置');
  if (!cfg.sessionCookie && !cfg.password) {
    throw new Error('ONEAPI_SESSION_COOKIE 或 ONEAPI_ADMIN_PASSWORD 未配置');
  }
  let session = cfg.sessionCookie;
  if (!session) session = await login(cfg);
  const cookie = cookieHeader(cfg, session);
  if (!cookie) {
    throw new Error('无法获取 One API 管理员会话，请在 .env 设置 ONEAPI_SESSION_COOKIE');
  }
  if (!id) throw new Error('updateToken 缺少令牌 id');

  const body = {
    id: Number(id),
    name: String(name || 'redeem').slice(0, 30),
    remain_quota: Number(remainQuota) || 0,
    expired_time: Number(expiredTime) || -1,
    unlimited_quota: Boolean(unlimitedQuota),
  };
  if (models) body.models = String(models);

  const { payload } = await fetchJson(`${cfg.baseUrl}/api/token/`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
  if (!payload.success) {
    throw new Error(`One API 更新令牌失败: ${payload.message || '未知错误'}`);
  }
  return {
    id: payload.data?.id ?? Number(id),
    name: payload.data?.name,
    remainQuota: payload.data?.remain_quota,
    expiredTime: payload.data?.expired_time,
  };
}

// 查询消费日志：GET /api/log/?type=2&start_timestamp=&end_timestamp=&p=0
// type=2 是 LogTypeConsume（见 vendor/one-api/model/log.go）。管理员会话可读全量。
async function getLogs({ type = 2, startTimestamp = 0, endTimestamp = 0, page = 0, tokenName = '' } = {}) {
  const cfg = configFromEnv();
  if (!cfg.baseUrl) throw new Error('ONEAPI_BASE_URL 未配置');
  if (!cfg.sessionCookie && !cfg.password) {
    throw new Error('ONEAPI_SESSION_COOKIE 或 ONEAPI_ADMIN_PASSWORD 未配置');
  }
  let session = cfg.sessionCookie;
  if (!session) session = await login(cfg);
  const cookie = cookieHeader(cfg, session);
  if (!cookie) throw new Error('无法获取 One API 管理员会话');

  const params = new URLSearchParams({
    type: String(type),
    start_timestamp: String(startTimestamp),
    end_timestamp: String(endTimestamp),
    p: String(page),
  });
  if (tokenName) params.set('token_name', tokenName);
  const { payload } = await fetchJson(`${cfg.baseUrl}/api/log/?${params}`, {
    headers: { Cookie: cookie },
  });
  if (!payload.success) throw new Error(`One API 查询日志失败: ${payload.message || '未知错误'}`);
  return Array.isArray(payload.data) ? payload.data : [];
}

// 查询令牌列表：GET /api/token/，用于把 token_id -> token_name 映射回订单。
async function listTokens() {
  const cfg = configFromEnv();
  if (!cfg.baseUrl) throw new Error('ONEAPI_BASE_URL 未配置');
  let session = cfg.sessionCookie;
  if (!session && cfg.password) session = await login(cfg);
  const cookie = cookieHeader(cfg, session);
  if (!cookie) throw new Error('无法获取 One API 管理员会话');
  const { payload } = await fetchJson(`${cfg.baseUrl}/api/token/`, { headers: { Cookie: cookie } });
  if (!payload.success) throw new Error(`One API 查询令牌失败: ${payload.message || '未知错误'}`);
  return Array.isArray(payload.data) ? payload.data : [];
}

// 令牌启停：PUT /api/token/?status_only=1，body 只需 { id, status }。
// One API UpdateToken 在 status_only 分支只改 status，不会用零值覆盖额度/模型（见
// vendor/one-api/controller/token.go UpdateToken）。status: 1=启用 2=禁用。
async function setTokenStatus({ id, status }) {
  const cfg = configFromEnv();
  if (!cfg.baseUrl) throw new Error('ONEAPI_BASE_URL 未配置');
  if (!cfg.sessionCookie && !cfg.password) {
    throw new Error('ONEAPI_SESSION_COOKIE 或 ONEAPI_ADMIN_PASSWORD 未配置');
  }
  let session = cfg.sessionCookie;
  if (!session) session = await login(cfg);
  const cookie = cookieHeader(cfg, session);
  if (!cookie) throw new Error('无法获取 One API 管理员会话');
  if (!id) throw new Error('setTokenStatus 缺少令牌 id');
  const s = Number(status) === 1 ? 1 : 2;
  const { payload } = await fetchJson(`${cfg.baseUrl}/api/token/?status_only=1`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ id: Number(id), status: s }),
  });
  if (!payload.success) {
    throw new Error(`One API 设置令牌状态失败: ${payload.message || '未知错误'}`);
  }
  return { id: payload.data?.id ?? Number(id), status: payload.data?.status ?? s };
}

// 删除令牌：DELETE /api/token/:id。用于彻底回收子 Key。
async function deleteToken({ id }) {
  const cfg = configFromEnv();
  if (!cfg.baseUrl) throw new Error('ONEAPI_BASE_URL 未配置');
  if (!cfg.sessionCookie && !cfg.password) {
    throw new Error('ONEAPI_SESSION_COOKIE 或 ONEAPI_ADMIN_PASSWORD 未配置');
  }
  let session = cfg.sessionCookie;
  if (!session) session = await login(cfg);
  const cookie = cookieHeader(cfg, session);
  if (!cookie) throw new Error('无法获取 One API 管理员会话');
  if (!id) throw new Error('deleteToken 缺少令牌 id');
  const { payload } = await fetchJson(`${cfg.baseUrl}/api/token/${Number(id)}`, {
    method: 'DELETE',
    headers: { Cookie: cookie },
  });
  if (!payload.success) {
    throw new Error(`One API 删除令牌失败: ${payload.message || '未知错误'}`);
  }
  return { id: Number(id), deleted: true };
}

module.exports = {
  isConfigured, configFromEnv, login, createToken, updateToken, setTokenStatus, deleteToken,
  getLogs, listTokens, fetchJson,
};
