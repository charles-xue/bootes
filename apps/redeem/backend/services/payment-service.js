'use strict';

// 支付编排：把支付宝客户端、支付账本、钱包三者串起来。
// 核心不变量（不可妥协）：
//   1. 异步通知必须通过 RSA2 验签（mock 模式仅本地开发，返回明确标记）。
//   2. 通知引用的是服务端已创建的 out_trade_no，且 total_amount 与订单金额分毫不差。
//   3. 加钱用 cdb.credit({ refId: out_trade_no })，重复通知天然幂等。
//   4. 先 markPaid 拿到订单，再入账；入账失败抛错让支付宝重投，不会漏账。

const alipay = require('./alipay');
const store = require('./payment-store');
const cdb = require('./commerce-db');

const PAID_STATUSES = new Set(['TRADE_SUCCESS', 'TRADE_FINISHED']);

function amountYuanToCents(value) {
  // 支付宝金额是字符串「元」，用整数分比较，避免浮点误差。
  const yuan = Number(value);
  if (!Number.isFinite(yuan)) return NaN;
  return Math.round(yuan * 100);
}

function init() {
  store.initDatabase();
}

// 创建扫码支付单：服务端定金额 → 落库 → 调支付宝 precreate → 回写二维码。
async function createQrPayment({ userId, amountCents, subject }) {
  const order = store.createOrder({ userId, amountCents, subject });
  try {
    const response = await alipay.createQrPayment({
      outTradeNo: order.out_trade_no,
      totalAmountYuan: (order.amount_cents / 100),
      subject: order.subject
    });
    if (response.qr_code) store.setQrCode(order.out_trade_no, response.qr_code);
    return { ...store.getOrder(order.out_trade_no), qrCode: response.qr_code, mock: alipay.isMock() };
  } catch (error) {
    // 上游创建失败：关闭订单，不让用户对着无效二维码等待。
    store.markClosed(order.out_trade_no, error.message, 'alipay');
    throw error;
  }
}

// 主动查单对账：把支付宝查到的状态同步到支付单（仅在服务端确认金额一致时入账）。
async function syncPayment(outTradeNo) {
  const order = store.getOrder(outTradeNo);
  if (!order) throw new Error('支付单不存在');
  const result = await alipay.queryPayment({ outTradeNo });
  const paid = PAID_STATUSES.has(result.trade_status);
  if (!paid || order.status !== 'pending') {
    return { changed: false, order, remoteStatus: result.trade_status };
  }
  // 查单响应已通过同步验签；金额以服务端订单为准，无需信任远端金额。
  return { changed: true, ...settlePaid(order, result.trade_no, 'alipay-query') };
}

// 入账核心：markPaid 与 credit 必须一起成功。
function settlePaid(order, tradeNo, actor) {
  const marked = store.markPaid({
    outTradeNo: order.out_trade_no, tradeNo, actor, reason: '支付成功'
  });
  const credited = cdb.credit(order.user_id, {
    amount: order.amount_cents, type: 'topup', refType: 'payment',
    refId: order.out_trade_no, note: `支付宝充值 ${order.subject}`
  });
  cdb.queueNotification({
    userId: order.user_id, channel: 'log', event: 'payment_success',
    payload: { detail: `${(order.amount_cents / 100).toFixed(2)} 元` }
  });
  return {
    duplicate: marked.duplicate,
    order: store.getOrder(order.out_trade_no),
    balanceCents: credited.balance,
    creditedDuplicate: credited.duplicate
  };
}

// 处理支付宝异步通知。
// params 是已解析的表单对象（Express req.body），原始验签串由 alipay.verifyNotify 重建。
function handleNotify(params) {
  const cfg = alipay.configFromEnv();
  const mock = alipay.isMock();

  // 1) 验签
  if (!mock) {
    const key = cfg.alipayPublicKey;
    if (!key) throw new Error('支付宝公钥未配置，拒绝处理通知');
    if (!alipay.verifyNotify(params, key)) throw new Error('支付宝通知验签失败');
  } else if (params.sign !== 'MOCK-SIGN') {
    throw new Error('mock 模式通知签名不匹配');
  }

  // 2) 基础字段校验：只处理交易成功状态
  const outTradeNo = params.out_trade_no;
  const tradeStatus = params.trade_status;
  if (!outTradeNo) throw new Error('通知缺少 out_trade_no');
  if (!PAID_STATUSES.has(tradeStatus)) {
    // 未支付状态不改变支付单，回 success 让支付宝别重投。
    return { ignored: true, reason: `交易状态 ${tradeStatus} 非成功`, outTradeNo };
  }

  // 3) 订单必须存在，且金额一致（以服务端为准）
  const order = store.getOrder(outTradeNo);
  if (!order) throw new Error('通知引用的支付单不存在');
  const notifiedCents = amountYuanToCents(params.total_amount);
  if (!mock && notifiedCents !== order.amount_cents) {
    throw new Error(`通知金额与订单不一致：订单 ${order.amount_cents} 分，通知 ${params.total_amount} 元`);
  }
  // mock 模式允许不传 total_amount（测试简化），但传了就必须一致。
  if (mock && params.total_amount !== undefined && notifiedCents !== order.amount_cents) {
    throw new Error('mock 通知金额与订单不一致');
  }

  // 4) 幂等入账
  const result = settlePaid(order, params.trade_no, 'alipay-notify');
  return { ignored: false, ...result, mock };
}

// 管理员退款：先调支付宝退款接口，成功后改支付单状态并扣回钱包余额。
async function refundPayment({ outTradeNo, reason, operatorId, refundCents }) {
  const order = store.getOrder(outTradeNo);
  if (!order || order.status !== 'paid') throw new Error('仅已支付订单可退款');
  const amount = refundCents === undefined ? order.amount_cents : Math.trunc(Number(refundCents));
  const refund = store.createRefund({ outTradeNo, amountCents: amount, reason, operatorId });

  let response;
  try {
    response = await alipay.refundPayment({
      outTradeNo, tradeNo: order.trade_no,
      refundAmountYuan: amount / 100, refundReason: reason
    });
  } catch (error) {
    // 支付宝退款失败：把台账标记失败，保留记录供人工处理。
    store.db.prepare(`UPDATE payment_refunds SET status='failed' WHERE id=?`).run(refund.id);
    throw error;
  }

  store.markRefunded(outTradeNo, 'admin');
  // 扣回余额：用独立 refId，避免与入账的 refId 冲突；余额不足允许变负（忠实记录债务）。
  cdb.postTransaction({
    userId: order.user_id, amount: -amount, type: 'refund_chargeback',
    refType: 'payment-refund', refId: `refund-${outTradeNo}`, note: `支付宝退款 ${outTradeNo}`
  });
  cdb.queueNotification({
    userId: order.user_id, channel: 'log', event: 'payment_refunded',
    payload: { detail: `${(amount / 100).toFixed(2)} 元` }
  });
  return { success: true, refund, response };
}

module.exports = {
  init, createQrPayment, syncPayment, handleNotify, refundPayment,
  settlePaid, amountYuanToCents, PAID_STATUSES
};
