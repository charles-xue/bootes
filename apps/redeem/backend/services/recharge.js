'use strict';

// 充值通道适配器：只做确定性的 HTTP 调用，不再用随机数假装成功。
// 通道 config 是 JSON 字符串，字段见 redeem-system/README.md。

const DEFAULT_TIMEOUT_MS = 8000;

function interpolate(value, order) {
  if (typeof value !== 'string') return value;
  const vars = {
    orderId: order.order_id,
    email: order.account_email,
    plan: order.target_plan,
    session: order.user_session,
    code: order.code,
    productName: order.target_plan
  };
  // JSON body 中的 "{{key}}" 必须先做 JSON 转义，否则 Session 里的引号会写坏报文。
  return value
    .replace(/"\{\{(orderId|email|plan|session|code|productName)\}\}"/g, (_, key) => JSON.stringify(String(vars[key] ?? '')))
    .replace(/\{\{(orderId|email|plan|session|code|productName)\}\}/g, (_, key) => String(vars[key] ?? ''));
}

function parseConfig(channel) {
  try {
    let parsed = JSON.parse(channel.config || '{}');
    // 兼容历史数据里被二次编码的 config 字符串。
    if (typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
    }
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    throw new Error(`通道 ${channel.name} 的 config 不是合法 JSON`);
  }
}

async function callHttp(config, order) {
  const url = interpolate(config.url || '', order);
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('充值通道必须配置 http(s) 的 url');
  }

  const method = String(config.method || 'POST').toUpperCase();
  const headers = { ...(config.headers || {}) };
  if (config.apiKeyHeader && config.apiKey) {
    headers[config.apiKeyHeader] = config.apiKey;
  }
  if (!headers['Content-Type'] && method !== 'GET') {
    headers['Content-Type'] = 'application/json';
  }

  const bodyTemplate = config.body || JSON.stringify({
    orderId: '{{orderId}}',
    email: '{{email}}',
    plan: '{{plan}}',
    session: '{{session}}'
  });
  const body = method === 'GET' ? undefined : interpolate(bodyTemplate, order);

  const response = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS)
  });
  const text = await response.text();
  let payload = text;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    // 非 JSON 响应保留原文，下面只截取前 200 字符用于报错
  }

  if (!response.ok) {
    throw new Error(`上游返回 ${response.status}: ${String(text).slice(0, 200)}`);
  }
  if (config.successField && payload && typeof payload === 'object') {
    const field = config.successField.split('.').reduce((acc, key) => acc?.[key], payload);
    if (!field) {
      throw new Error(`上游未确认成功（${config.successField} 为假）: ${String(text).slice(0, 200)}`);
    }
  }

  return {
    success: true,
    message: '充值成功',
    data: { status: response.status, response: payload }
  };
}

async function processRecharge(order, channel) {
  const config = parseConfig(channel);

  switch (channel.type) {
    case 'mock':
      if (config.mock_success === false) {
        return { success: false, error: config.mock_error || 'mock 通道被配置为失败，用于验证退卡与重试' };
      }
      return {
        success: true,
        message: 'mock 充值成功（未调用真实上游）',
        data: { orderId: order.order_id, mode: 'mock' }
      };
    case 'http':
    case 'oneapi':
      return await callHttp(config, order);
    default:
      return { success: false, error: `不支持的充值通道类型: ${channel.type}` };
  }
}

module.exports = { processRecharge, interpolate, parseConfig };
