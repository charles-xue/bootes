'use strict';

// 订单完成后自动发放 One API 令牌（零 express 依赖，便于独立测试）。
// 未配置 One API 时静默跳过，绝不阻断充值流程。

const oneapi = require('./oneapi-client');
const credentials = require('./credential-store');

async function autoIssueOnCompletion(order) {
  if (!order || order.status !== 'completed') return { skipped: true, reason: '订单未完成' };
  // 续费订单复用已有令牌（在 business/recharge 里直接 updateToken），不能再建新令牌。
  if (order.channel === 'recharge') return { skipped: true, reason: '续费订单复用已有令牌' };
  if (!oneapi.isConfigured()) return { skipped: true, reason: 'One API 未配置' };
  try {
    const issued = await oneapi.createToken({
      name: `redeem:${String(order.order_id).slice(0, 8)}`,
      remainQuota: process.env.ONEAPI_DEFAULT_QUOTA || 0,
    });
    credentials.issue({
      orderId: order.order_id,
      userId: order.user_id,
      email: order.account_email,
      apiKey: issued.key,
      tokenId: issued.tokenId,
      tokenName: issued.name,
      remainQuota: issued.remainQuota,
    });
    return { skipped: false, issued };
  } catch (error) {
    credentials.markFailed({ orderId: order.order_id, error: error.message });
    return { skipped: false, error: error.message };
  }
}

// 包装 db.updateOrderStatus：订单进入 completed 即自动发放；幂等不重复包装。
function wireAutoIssue(db) {
  if (db.__accountAutoIssueWired) return false;
  const original = db.updateOrderStatus.bind(db);
  db.updateOrderStatus = (orderId, status, errorMessage, actor) => {
    const result = original(orderId, status, errorMessage, actor);
    if (status === 'completed') {
      setImmediate(() => {
        autoIssueOnCompletion(db.getOrder(orderId)).catch((e) =>
          console.error('[oneapi] 自动发放失败:', e.message)
        );
      });
    }
    return result;
  };
  db.__accountAutoIssueWired = true;
  return true;
}

module.exports = { autoIssueOnCompletion, wireAutoIssue };
