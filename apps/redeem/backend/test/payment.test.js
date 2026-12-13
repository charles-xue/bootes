'use strict';

// 支付宝支付测试：RSA2 签名/验签闭环、通知验签、金额篡改拒绝、幂等入账、状态机。
// 用临时 DB + 临时生成密钥对，隔离真实环境与并行会话。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-pay-'));
process.env.PAYMENT_DB_PATH = path.join(tmp, 'payment.db');
process.env.COMMERCE_DB_PATH = path.join(tmp, 'commerce.db');
process.env.ALIPAY_MOCK = 'false'; // 明确关闭 mock，测真实验签路径

// 生成测试密钥对（支付宝公钥对应支付宝私钥，商户私钥对应商户公钥）
const { privateKey: merchantPrivate, publicKey: merchantPublic } =
  crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
const { privateKey: alipayPrivate, publicKey: alipayPublic } =
  crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
process.env.ALIPAY_APP_ID = '2021000000000001';
process.env.ALIPAY_PRIVATE_KEY = merchantPrivate;
process.env.ALIPAY_PUBLIC_KEY = alipayPublic;

const alipay = require('../services/alipay');
const store = require('../services/payment-store');
const payment = require('../services/payment-service');
const cdb = require('../services/commerce-db');
cdb.initCommerceDatabase();
payment.init();

// 构造一个通过支付宝私钥签名的合法通知（模拟支付宝服务器）。
function signedNotify(overrides = {}) {
  const params = {
    app_id: '2021000000000001',
    out_trade_no: overrides.out_trade_no || 'TEST-ORDER-1',
    trade_status: overrides.trade_status || 'TRADE_SUCCESS',
    total_amount: overrides.total_amount || '12.50',
    trade_no: overrides.trade_no || 'ALI-TRADE-1',
    notify_time: '2026-12-13 17:00:00',
    ...overrides
  };
  delete params.sign;
  delete params.sign_type;
  const content = alipay.buildSignContent(params);
  params.sign = crypto.createSign('RSA-SHA256').update(content, 'utf8').sign(alipayPrivate, 'base64');
  params.sign_type = 'RSA2';
  return params;
}

function seedPaymentOrder(userId = 42, amountCents = 1250) {
  return store.createOrder({ userId, amountCents, subject: '测试充值' });
}

test('支付宝配置检测：密钥齐全视为已配置，mock 关闭', () => {
  assert.equal(alipay.isConfigured(), true);
  assert.equal(alipay.isMock(), false);
});

test('RSA2 签名与验签闭环：合法签名通过，篡改参数失败', () => {
  const notify = signedNotify();
  assert.equal(alipay.verifyNotify(notify, alipayPublic), true);
  const tampered = { ...notify, total_amount: '999.00' };
  assert.equal(alipay.verifyNotify(tampered, alipayPublic), false);
});

test('同步响应验签：含大括号的 JSON 串验签通过', () => {
  const payload = { code: '10000', msg: 'Success', out_trade_no: 'X1', qr_code: 'https://qr.alipay.com/abc' };
  const raw = JSON.stringify(payload);
  const sig = crypto.createSign('RSA-SHA256').update(raw, 'utf8').sign(alipayPrivate, 'base64');
  assert.equal(alipay.verifySyncResponse(raw, sig, alipayPublic), true);
  assert.equal(alipay.verifySyncResponse(raw, sig, merchantPublic), false);
});

test('异步通知：合法签名 + 金额一致 → 入账钱包，状态变 paid', () => {
  const order = seedPaymentOrder();
  const before = cdb.getBalance(order.user_id);
  const result = payment.handleNotify(signedNotify({ out_trade_no: order.out_trade_no }));
  assert.equal(result.ignored, false);
  assert.equal(result.duplicate, false);
  assert.equal(cdb.getBalance(order.user_id), before + order.amount_cents);
  assert.equal(store.getOrder(order.out_trade_no).status, 'paid');
});

test('异步通知：金额篡改被拒（即使签名对）', () => {
  const order = seedPaymentOrder(77, 1250);
  // 用错误金额签名：签名本身合法，但金额与服务端订单不符
  const notify = signedNotify({ out_trade_no: order.out_trade_no, total_amount: '1.00' });
  assert.throws(() => payment.handleNotify(notify), /金额与订单不一致/);
  assert.equal(store.getOrder(order.out_trade_no).status, 'pending');
});

test('异步通知：伪造签名被拒，不入账', () => {
  const order = seedPaymentOrder(88, 500);
  const fake = signedNotify({ out_trade_no: order.out_trade_no });
  fake.sign = crypto.randomBytes(64).toString('base64');
  assert.throws(() => payment.handleNotify(fake), /验签失败/);
  assert.equal(store.getOrder(order.out_trade_no).status, 'pending');
});

test('异步通知：重复通知幂等，不重复入账', () => {
  const order = seedPaymentOrder(99, 800);
  const notify = signedNotify({ out_trade_no: order.out_trade_no, total_amount: '8.00' });
  const before = cdb.getBalance(order.user_id);
  payment.handleNotify(notify);
  const second = payment.handleNotify(notify);
  assert.equal(second.duplicate, true);
  assert.equal(cdb.getBalance(order.user_id), before + 800);
});

test('支付单状态机：已支付订单不能关闭，退款后不能再标记支付', () => {
  const order = seedPaymentOrder(123, 600);
  payment.handleNotify(signedNotify({ out_trade_no: order.out_trade_no, total_amount: '6.00' }));
  assert.throws(() => store.markClosed(order.out_trade_no, 'test'), /已支付/);
  store.markRefunded(order.out_trade_no, 'test');
  const again = store.markPaid({ outTradeNo: order.out_trade_no, tradeNo: 'X' });
  assert.equal(again.duplicate, true);
});

test('非成功交易状态：忽略但不报错', () => {
  const order = seedPaymentOrder(456, 300);
  const result = payment.handleNotify(signedNotify({
    out_trade_no: order.out_trade_no, trade_status: 'WAIT_BUYER_PAY'
  }));
  assert.equal(result.ignored, true);
  assert.equal(store.getOrder(order.out_trade_no).status, 'pending');
});
