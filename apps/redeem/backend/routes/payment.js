'use strict';

// 支付宝支付路由：用户侧创建/查单、异步通知、管理员退款与对账。
// 通知接口必须免登录（支付宝服务器调用），安全性完全依赖 RSA2 验签 + 金额校验。

const express = require('express');
const payment = require('../services/payment-service');
const store = require('../services/payment-store');
const alipay = require('../services/alipay');
const { rateLimit } = require('../middleware/rateLimit');

const limiter = rateLimit({ windowMs: 60_000, max: 20, key: 'payment' });

module.exports = function createPaymentRouter({ requireAuth, requireAdmin }) {
  const router = express.Router();

  // ---------- 免登录：支付宝异步通知 ----------
  // express.json() 已解析表单等价对象；验签按支付宝规范重建待验签串。
  router.post('/notify', async (req, res) => {
    try {
      const result = payment.handleNotify(req.body || {});
      // 支付宝要求成功应答固定字符串，不能返回 JSON。
      res.type('text/plain').send('success');
    } catch (error) {
      console.error('[alipay] 通知处理失败:', error.message);
      // 应答非 success，支付宝会按策略重投，避免漏账。
      res.status(400).type('text/plain').send('fail');
    }
  });

  // ---------- 公开：支付能力状态（前端据此显示「未配置」提示） ----------
  router.get('/status', (req, res) => {
    res.json({
      success: true,
      data: {
        configured: alipay.isConfigured(),
        mock: alipay.isMock(),
        sandbox: alipay.configFromEnv().sandbox
      }
    });
  });

  // ---------- 用户侧 ----------
  router.use(limiter);
  router.use(requireAuth);

  router.post('/create', async (req, res) => {
    try {
      const { amountCents, subject } = req.body || {};
      const result = await payment.createQrPayment({
        userId: req.user.id, amountCents, subject: subject || '余额充值'
      });
      res.json({
        success: true,
        data: {
          outTradeNo: result.out_trade_no,
          amountCents: result.amount_cents,
          qrCode: result.qrCode,
          status: result.status,
          mock: result.mock
        }
      });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/orders', (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
      res.json({
        success: true,
        data: store.listOrders(req.user.id, limit, req.query.offset)
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get('/orders/:outTradeNo', (req, res) => {
    const order = store.getOrderForUser(req.params.outTradeNo, req.user.id, req.user.role === 'admin');
    if (!order) return res.status(404).json({ error: '支付单不存在或不属于当前用户' });
    res.json({ success: true, data: order });
  });

  // 主动查单：用户可点击「我已支付」触发对账，防止通知丢失。
  router.post('/sync/:outTradeNo', async (req, res) => {
    try {
      const order = store.getOrderForUser(req.params.outTradeNo, req.user.id, req.user.role === 'admin');
      if (!order) return res.status(404).json({ error: '支付单不存在' });
      const result = await payment.syncPayment(req.params.outTradeNo);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  // ---------- 管理员 ----------
  router.get('/admin/refunds', requireAdmin, (req, res) => {
    res.json({ success: true, data: store.listRefunds(req.query.limit) });
  });

  router.post('/admin/refund/:outTradeNo', requireAdmin, async (req, res) => {
    try {
      const { reason, amountCents } = req.body || {};
      const result = await payment.refundPayment({
        outTradeNo: req.params.outTradeNo,
        reason, operatorId: req.user.id, refundCents: amountCents
      });
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/admin/orders/:outTradeNo/events', requireAdmin, (req, res) => {
    const events = store.getEvents(req.params.outTradeNo);
    if (!events.length && !store.getOrder(req.params.outTradeNo)) {
      return res.status(404).json({ error: '支付单不存在' });
    }
    res.json({ success: true, data: events });
  });

  return router;
};
