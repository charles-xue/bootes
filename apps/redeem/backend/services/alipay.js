'use strict';

// 支付宝当面付客户端：仅用 Node 内置 crypto 实现 RSA2(SHA256withRSA) 签名与验签，
// 不引入官方 SDK，避免额外依赖。密钥只从环境变量读取，绝不入库或经公开接口回传。
//
// 支持的接口：
//   - alipay.trade.precreate  当面付扫码（生成二维码）
//   - alipay.trade.query      主动查单（对账）
//   - alipay.trade.refund     退款
// 异步通知验签由 verifyNotify() 提供，调用方必须再校验 out_trade_no / total_amount。
//
// 无密钥时进入 mock 模式：确定性生成二维码链接与成功响应，便于本地跑通全流程；
// mock 模式下 verifyNotify 也用固定签名，仅用于测试，生产必须显式配置真实密钥。

const crypto = require('crypto');

const PROD_GATEWAY = 'https://openapi.alipay.com/gateway.do';
const SANDBOX_GATEWAY = 'https://openapi-sandbox.dl.alipaydev.com/gateway.do';

function configFromEnv() {
  const sandbox = String(process.env.ALIPAY_SANDBOX || '').toLowerCase() === 'true';
  return {
    appId: process.env.ALIPAY_APP_ID || '',
    privateKey: process.env.ALIPAY_PRIVATE_KEY || '',
    alipayPublicKey: process.env.ALIPAY_PUBLIC_KEY || '',
    gateway: process.env.ALIPAY_GATEWAY || (sandbox ? SANDBOX_GATEWAY : PROD_GATEWAY),
    notifyUrl: process.env.ALIPAY_NOTIFY_URL || '',
    returnUrl: process.env.ALIPAY_RETURN_URL || '',
    timeoutMs: Number(process.env.ALIPAY_TIMEOUT_MS) || 8000,
    sandbox
  };
}

// 配置齐全才允许真实调用；只有一个密钥也算未配置，避免半套配置导致诡异错误。
function isConfigured() {
  const c = configFromEnv();
  return Boolean(c.appId && c.privateKey && c.alipayPublicKey);
}

function isMock() {
  return !isConfigured() && String(process.env.ALIPAY_MOCK || '').toLowerCase() === 'true';
}

// 把 PEM 或裸 base64 公钥统一成 PEM 格式（支付宝工具导出的常是裸串）。
function normalizePublicKey(key) {
  if (!key) return '';
  const trimmed = key.trim();
  if (trimmed.startsWith('-----BEGIN')) return trimmed;
  const body = trimmed.replace(/\s/g, '');
  return `-----BEGIN PUBLIC KEY-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`;
}

function normalizePrivateKey(key) {
  if (!key) return '';
  const trimmed = key.trim();
  if (trimmed.startsWith('-----BEGIN')) return trimmed;
  const body = trimmed.replace(/\s/g, '');
  return `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
}

// 字典序拼接待签名串：排除 sign/sign_type，空值不参与（与支付宝 SDK 一致）。
function buildSignContent(params) {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type')
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function sign(params, privateKeyPem) {
  const content = buildSignContent(params);
  const key = normalizePrivateKey(privateKeyPem);
  return crypto.createSign('RSA-SHA256').update(content, 'utf8').sign(key, 'base64');
}

// 同步响应验签：对待验签 JSON 字符串（含大括号）验签。
function verifySyncResponse(rawJson, signature, alipayPublicKey) {
  try {
    const key = normalizePublicKey(alipayPublicKey);
    return crypto.createVerify('RSA-SHA256')
      .update(rawJson, 'utf8')
      .verify(key, Buffer.from(signature, 'base64'));
  } catch (error) {
    return false;
  }
}

// 异步通知验签：参数先 URLDecode，再排除 sign/sign_type 字典序拼串。
function verifyNotify(params, alipayPublicKey) {
  if (!params || !params.sign) return false;
  const decoded = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === 'sign' || k === 'sign_type') continue;
    decoded[k] = decodeURIComponent(String(v));
  }
  const content = buildSignContent(decoded);
  try {
    const key = normalizePublicKey(alipayPublicKey);
    return crypto.createVerify('RSA-SHA256')
      .update(content, 'utf8')
      .verify(key, Buffer.from(params.sign, 'base64'));
  } catch (error) {
    return false;
  }
}

// 生成支付宝请求时间戳：YYYY-MM-DD HH:MM:SS
function alipayTimestamp(date = new Date()) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function mockResponse(method, biz) {
  if (method === 'alipay.trade.precreate') {
    return {
      code: '10000', msg: 'Success',
      out_trade_no: biz.out_trade_no,
      qr_code: `mock://alipay/qr/${encodeURIComponent(biz.out_trade_no)}`
    };
  }
  if (method === 'alipay.trade.query') {
    return {
      code: '10000', msg: 'Success',
      out_trade_no: biz.out_trade_no || biz.trade_no,
      trade_status: 'WAIT_BUYER_PAY', trade_no: 'MOCK-TRADE-NO'
    };
  }
  if (method === 'alipay.trade.refund') {
    return { code: '10000', msg: 'Success', refund_fee: String(biz.refund_amount) };
  }
  return { code: '10000', msg: 'Success (mock)' };
}

// 统一请求入口：构造公共参数 → RSA2 签名 → POST form → 解析 xxx_response → 验签。
async function request(method, bizContent) {
  const cfg = configFromEnv();
  if (!isConfigured()) {
    if (isMock()) return mockResponse(method, bizContent);
    throw new Error('支付宝未配置：请设置 ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY / ALIPAY_PUBLIC_KEY');
  }

  const common = {
    app_id: cfg.appId,
    method,
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: alipayTimestamp(),
    version: '1.0',
    biz_content: JSON.stringify(bizContent)
  };
  if (cfg.notifyUrl) common.notify_url = cfg.notifyUrl;
  if (cfg.returnUrl && method === 'alipay.trade.page.pay') common.return_url = cfg.returnUrl;

  common.sign = sign(common, cfg.privateKey);

  const body = new URLSearchParams(common).toString();
  const response = await fetch(cfg.gateway, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body,
    signal: AbortSignal.timeout(cfg.timeoutMs)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`支付宝网关返回 ${response.status}`);

  let payload;
  try { payload = JSON.parse(text); }
  catch (error) { throw new Error('支付宝响应不是合法 JSON'); }

  const responseKey = `${method.replace(/\./g, '_')}_response`;
  const envelope = payload[responseKey];
  if (!envelope) {
    throw new Error(payload.error_response?.sub_msg || '支付宝响应缺少业务数据');
  }

  // 同步验签：对 xxx_response 的原始 JSON 字符串验签（含首尾大括号）。
  // 用 JSON.stringify 重建可能与原始字节有差异（如斜杠转义），优先做一次严格验签，
  // 失败时再尝试转义正斜杠后验签（支付宝文档建议）。
  const raw = JSON.stringify(envelope);
  let valid = payload.sign ? verifySyncResponse(raw, payload.sign, cfg.alipayPublicKey) : false;
  if (!valid && raw.includes('://')) {
    valid = verifySyncResponse(raw.replace(/\//g, '\\/'), payload.sign, cfg.alipayPublicKey);
  }
  if (!valid) throw new Error('支付宝同步响应验签失败，已丢弃响应');

  if (envelope.code !== '10000') {
    throw new Error(envelope.sub_msg || envelope.msg || `支付宝业务失败(code=${envelope.code})`);
  }
  return envelope;
}

// 当面付扫码：生成二维码链接。金额单位元，字符串保留两位小数。
async function createQrPayment({ outTradeNo, totalAmountYuan, subject, body }) {
  if (!outTradeNo || !totalAmountYuan || !subject) {
    throw new Error('缺少 outTradeNo / totalAmountYuan / subject');
  }
  const amount = Number(totalAmountYuan);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('支付金额必须大于 0');
  return await request('alipay.trade.precreate', {
    out_trade_no: outTradeNo,
    total_amount: amount.toFixed(2),
    subject,
    body: body || undefined
  });
}

async function queryPayment({ outTradeNo, tradeNo }) {
  if (!outTradeNo && !tradeNo) throw new Error('缺少订单号');
  return await request('alipay.trade.query', {
    out_trade_no: outTradeNo || undefined,
    trade_no: tradeNo || undefined
  });
}

async function refundPayment({ outTradeNo, tradeNo, refundAmountYuan, refundReason }) {
  if (!outTradeNo && !tradeNo) throw new Error('缺少订单号');
  const amount = Number(refundAmountYuan);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('退款金额必须大于 0');
  return await request('alipay.trade.refund', {
    out_trade_no: outTradeNo || undefined,
    trade_no: tradeNo || undefined,
    refund_amount: amount.toFixed(2),
    refund_reason: refundReason || '用户申请退款'
  });
}

module.exports = {
  configFromEnv, isConfigured, isMock,
  normalizePublicKey, normalizePrivateKey,
  buildSignContent, sign, verifySyncResponse, verifyNotify,
  alipayTimestamp, request,
  createQrPayment, queryPayment, refundPayment,
  PROD_GATEWAY, SANDBOX_GATEWAY
};
