'use strict';

// 用户侧商务接口：订阅、钱包、邀请、退款到余额。
// 全部需要登录；资金操作按 req.user.id 归属，管理员也不能代普通用户消费。

const express = require('express');
const cdb = require('../services/commerce-db');
const commerce = require('../services/commerce');
const { rateLimit } = require('../middleware/rateLimit');

const limiter = rateLimit({ windowMs: 60_000, max: 30, key: 'commerce' });

module.exports = function createCommerceRouter({ db, requireAuth }) {
  const router = express.Router();
  router.use(requireAuth, limiter);

  // 概览：余额 / 分组 / 当前订阅 / 邀请码
  router.get('/overview', (req, res) => {
    try {
      const userId = req.user.id;
      const profile = cdb.getProfile(userId);
      res.json({
        success: true,
        data: {
          balanceCents: cdb.getBalance(userId),
          group: profile.group,
          inviteCode: profile.invite_code,
          invitedBy: profile.invited_by,
          subscription: cdb.getActiveSubscription(userId)
        }
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get('/plans', (req, res) => {
    res.json({ success: true, data: cdb.listPlans() });
  });

  // 余额兑换套餐；可选优惠券码。
  router.post('/subscribe', (req, res) => {
    try {
      const { planCode, couponCode } = req.body || {};
      if (!planCode) return res.status(400).json({ error: '缺少套餐代码' });
      const result = cdb.subscribe(req.user.id, planCode, { couponCode });
      commerce.notifyUser(req.user.id, 'subscription_created', { detail: result.planName });
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/subscriptions', (req, res) => {
    res.json({ success: true, data: cdb.listSubscriptions(req.user.id) });
  });

  router.get('/wallet', (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
      res.json({
        success: true,
        data: {
          balanceCents: cdb.getBalance(req.user.id),
          transactions: cdb.listTransactions(req.user.id, limit, req.query.offset)
        }
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // 把失败订单的卡面价退到余额（卡密同时作废，防双重得利）
  router.post('/refund-to-balance', (req, res) => {
    try {
      const { orderId } = req.body || {};
      if (!orderId) return res.status(400).json({ error: '缺少订单号' });
      const result = commerce.refundToBalance({
        db, orderId, userId: req.user.id,
        actor: req.user.role === 'admin' ? 'admin' : 'user'
      });
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/invite/bind', (req, res) => {
    try {
      const { code } = req.body || {};
      const result = cdb.bindInvite(req.user.id, code);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/referrals', (req, res) => {
    res.json({ success: true, data: cdb.listReferrals(req.user.id) });
  });

  // 优惠券预览：只返回折扣金额，不泄露他人使用记录
  router.post('/coupon/preview', (req, res) => {
    try {
      const { code, amountCents } = req.body || {};
      const result = cdb.previewCoupon(code, amountCents, req.user.id);
      if (!result) return res.json({ success: true, data: null });
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/usage', (req, res) => {
    res.json({ success: true, data: cdb.getUsageByUser(req.user.id, req.query.limit) });
  });

  router.get('/notifications', (req, res) => {
    res.json({ success: true, data: cdb.listNotifications(req.user.id, req.query.limit) });
  });

  return router;
};
