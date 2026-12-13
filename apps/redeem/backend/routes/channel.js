const express = require('express');
const router = express.Router();
const db = require('../db');
const { processRecharge } = require('../services/recharge');
const { requireAuth, requireAdmin } = require('./auth');

// 手工重放通道：只允许管理员调用，且不再用随机数模拟成败。
router.use(requireAuth, requireAdmin);

router.post('/process/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { channelName } = req.body;
    const order = db.getOrder(orderId);
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
    if (order.status === 'completed') {
      return res.status(409).json({ error: '订单已完成，不可重复充值' });
    }

    const channels = db.getChannels();
    const channel = channelName
      ? channels.find((item) => item.name === channelName)
      : channels[0];
    if (!channel) {
      return res.status(400).json({ error: '没有可用的充值通道' });
    }

    let result;
    try {
      result = await processRecharge(order, channel);
    } catch (error) {
      result = { success: false, error: error.message };
    }

    db.recordChannelResult(channel.id, result.success, result.error || null);
    if (result.success) {
      db.updateOrderStatus(orderId, 'completed', null, 'admin-replay');
    } else {
      db.updateOrderStatus(orderId, 'failed', result.error || '未知原因', 'admin-replay');
      db.refundCode(orderId, result.error || '充值失败');
    }

    res.json({ success: result.success, data: { ...result, channel: channel.name } });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
