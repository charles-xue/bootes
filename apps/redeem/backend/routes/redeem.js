const express = require('express');
const router = express.Router();
const db = require('../db');
const { processRecharge, interpolate } = require('../services/recharge');
const { requireAuth } = require('./auth');
const { rateLimit } = require('../middleware/rateLimit');

// 卡密/会话类接口限流，抵御暴力枚举与滥用
const redeemLimiter = rateLimit({ windowMs: 60_000, max: 20, key: 'redeem' });
router.use(redeemLimiter);

function optionalUser(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  return db.getSession(auth.slice(7));
}

function pickChannel(channels, order, channelName) {
  if (channelName) {
    return channels.find((channel) => channel.name === channelName) || null;
  }
  if (order.target_plan) {
    const byPlan = channels.find((channel) => (channel.config || '').includes(order.target_plan));
    if (byPlan) return byPlan;
  }
  // 健康调度：只用未熔断通道，按优先级 / 成功率排序（getHealthyChannels 已排好序）
  return channels[0] || null;
}

async function runRecharge(order, channelName) {
  // 指定通道时仍允许（管理员手工重放），但自动选择只用健康通道
  const pool = channelName ? db.getChannels() : db.getHealthyChannels();
  const channel = pickChannel(pool, order, channelName);
  if (!channel) {
    const error = '没有可用的充值通道（可能全部处于熔断冷却中），请先在后台配置';
    db.updateOrderStatus(order.order_id, 'failed', error);
    db.refundCode(order.order_id, error);
    return { success: false, error };
  }

  let result;
  try {
    result = await processRecharge(order, channel);
  } catch (error) {
    result = { success: false, error: error.message };
  }

  // 记录通道健康度：成功清零连续失败，连续失败达阈值自动熔断
  db.recordChannelResult(channel.id, result.success, result.error || null);

  if (result.success) {
    db.updateOrderStatus(order.order_id, 'completed', null, 'recharge');
  } else {
    db.updateOrderStatus(order.order_id, 'failed', result.error || '未知原因', 'recharge');
    db.refundCode(order.order_id, result.error || '充值失败');
  }
  return { ...result, channel: channel.name, type: channel.type };
}

router.post('/verify', (req, res) => {
  try {
    const { code } = req.body;
    if (!code) {
      return res.status(400).json({ error: '请输入卡密' });
    }
    const codeInfo = db.verifyCode(code.toUpperCase());
    if (!codeInfo) {
      return res.status(404).json({ error: '卡密无效或已被使用' });
    }
    res.json({
      success: true,
      data: {
        code: codeInfo.code,
        productName: codeInfo.product_name,
        price: codeInfo.price,
        type: codeInfo.type
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Atomically claim code -> recharge -> complete, or refund the code on failure.
// 支持 Idempotency-Key 头：网络重试返回首次结果，避免重复下单/重复充值。
router.post('/submit', async (req, res) => {
  const idemKey = req.headers['idempotency-key'] || null;
  let acquired = false;
  try {
    const { code, session, email, channel } = req.body;
    if (!code || !session || !email) {
      return res.status(400).json({ error: '缺少必要参数' });
    }

    // 幂等：同一 key 的并发/重试请求，已完成则返回缓存结果，处理中则提示稍后
    acquired = db.acquireIdempotency(idemKey);
    if (!acquired) {
      const prior = db.getIdempotency(idemKey);
      if (prior?.status === 'done' && prior.result) {
        return res.json(JSON.parse(prior.result));
      }
      return res.status(409).json({ error: '重复请求正在处理中，请稍后查询订单状态' });
    }

    const user = optionalUser(req);
    const orderResult = db.createOrder({
      code: code.toUpperCase(),
      session,
      email,
      channel: channel || 'default',
      userId: user ? user.user_id : null
    });
    const order = db.getOrder(orderResult.orderId);
    const result = await runRecharge(order, channel);

    const response = {
      success: true,
      data: {
        orderId: orderResult.orderId,
        productName: orderResult.productName,
        status: result.success ? 'completed' : 'refunded',
        channel: result.channel || null,
        error: result.error || null
      }
    };
    db.completeIdempotency(idemKey, response);
    acquired = false; // 已完成，避免 catch 误清理
    res.json(response);
  } catch (error) {
    if (acquired) db.failIdempotency(idemKey);
    res.status(400).json({ error: error.message });
  }
});

// Retry a failed/refunded order; the code is re-claimed atomically first.
router.post('/retry/:orderId', requireAuth, async (req, res) => {
  try {
    const order = db.getOrder(req.params.orderId);
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
    const isOwner = order.user_id && order.user_id === req.user.id;
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ error: '无权重试该订单' });
    }
    if (!db.claimForRetry(order.order_id)) {
      return res.status(409).json({ error: '订单状态不允许重试，或卡密已被占用' });
    }

    const fresh = db.getOrder(order.order_id);
    const result = await runRecharge(fresh, req.body.channel);
    res.json({
      success: result.success,
      data: {
        orderId: fresh.order_id,
        status: result.success ? 'completed' : 'refunded',
        channel: result.channel || null,
        attempts: (fresh.attempts || 0) + 1,
        error: result.error || null
      }
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/status/:orderId', (req, res) => {
  try {
    const order = db.getOrder(req.params.orderId);
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
    const user = optionalUser(req);
    if (user && order.user_id && order.user_id !== user.user_id && user.role !== 'admin') {
      return res.status(403).json({ error: '无权查看该订单' });
    }

    res.json({
      success: true,
      data: {
        orderId: order.order_id,
        status: order.status,
        targetPlan: order.target_plan,
        errorMessage: order.error_message,
        attempts: order.attempts,
        refundedAt: order.refunded_at,
        createdAt: order.created_at,
        updatedAt: order.updated_at,
        completedAt: order.completed_at
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Real account lookup when a channel supplies accountUrl; otherwise clearly marked mock.
router.post('/check-account', async (req, res) => {
  try {
    const { session } = req.body;
    if (!session) {
      return res.status(400).json({ error: '请提供 Session 信息' });
    }

    let sessionData;
    try {
      sessionData = typeof session === 'string' ? JSON.parse(session) : session;
    } catch (error) {
      return res.status(400).json({ error: 'Session 格式无效' });
    }

    const channel = db.getChannels().find((item) => {
      try {
        return Boolean(JSON.parse(item.config || '{}').accountUrl);
      } catch (error) {
        return false;
      }
    });

    if (channel) {
      const config = JSON.parse(channel.config || '{}');
      const url = interpolate(config.accountUrl, { user_session: JSON.stringify(sessionData) });
      const response = await fetch(url, {
        headers: config.accountHeaders || {},
        signal: AbortSignal.timeout(config.timeoutMs || 8000)
      });
      if (!response.ok) {
        return res.status(502).json({ error: `账号查询上游返回 ${response.status}` });
      }
      return res.json({ success: true, mock: false, data: await response.json() });
    }

    res.json({
      success: true,
      mock: true,
      data: {
        email: sessionData.email || 'user@example.com',
        currentPlan: 'free',
        expiresAt: null
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
