'use strict';

// 管理员侧商务接口：套餐/分组/优惠券配置、余额调整、用量上报、毛利看板。
// 所有调整都需要管理员权限，且写操作走事务与唯一约束防重。

const express = require('express');
const cdb = require('../services/commerce-db');
const commerce = require('../services/commerce');
const notifier = require('../services/notifier');

module.exports = function createCommerceAdminRouter({ db, requireAuth, requireAdmin }) {
  const router = express.Router();
  router.use(requireAuth, requireAdmin);

  router.get('/margins', (req, res) => {
    try {
      const days = Math.max(1, Math.min(parseInt(req.query.days, 10) || 7, 90));
      res.json({ success: true, data: commerce.getMargins(days) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get('/plans', (req, res) => {
    res.json({ success: true, data: cdb.listPlans(false) });
  });

  router.post('/plans', (req, res) => {
    try {
      const { code, name, kind, durationDays, quota, priceCents } = req.body || {};
      const result = cdb.createPlan({ code, name, kind, durationDays, quota, priceCents });
      res.json({ success: true, data: { id: Number(result.lastInsertRowid) } });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/plans/:id/status', (req, res) => {
    try {
      const { status } = req.body || {};
      if (!['active', 'inactive'].includes(status)) throw new Error('状态只能是 active 或 inactive');
      cdb.db.prepare('UPDATE plans SET status = ? WHERE id = ?').run(status, req.params.id);
      res.json({ success: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/groups', (req, res) => {
    res.json({ success: true, data: cdb.listGroups() });
  });

  router.post('/groups', (req, res) => {
    try {
      const { code, name, discountBps, monthlyQuota, priority } = req.body || {};
      const result = cdb.createGroup({ code, name, discountBps, monthlyQuota, priority });
      res.json({ success: true, data: { id: Number(result.lastInsertRowid) } });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/groups/assign', (req, res) => {
    try {
      const { userId, groupId } = req.body || {};
      if (!userId || !groupId) throw new Error('缺少 userId / groupId');
      cdb.assignGroup(userId, groupId);
      res.json({ success: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/coupons', (req, res) => {
    res.json({ success: true, data: cdb.listCoupons() });
  });

  router.post('/coupons', (req, res) => {
    try {
      const { code, type, value, minSpendCents, maxUses, expiresAt } = req.body || {};
      const result = cdb.createCoupon({ code, type, value, minSpendCents, maxUses, expiresAt });
      res.json({ success: true, data: { id: Number(result.lastInsertRowid) } });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // 管理员调整余额：refId 必填且唯一，避免重复执行造成资金错误。
  router.post('/wallet/adjust', (req, res) => {
    try {
      const { userId, amountCents, refId, note } = req.body || {};
      if (!userId || !refId) throw new Error('缺少 userId / refId');
      const amount = Math.trunc(Number(amountCents));
      if (!Number.isInteger(amount) || amount === 0) throw new Error('金额必须是非零整数（分）');
      const result = amount > 0
        ? cdb.credit(userId, { amount, type: 'admin_adjust', refType: 'admin', refId, note })
        : cdb.debit(userId, { amount: -amount, type: 'admin_adjust', refType: 'admin', refId, note });
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // 用量/成本上报：上游调用回传后写入，供毛利看板聚合。
  router.post('/usage', (req, res) => {
    try {
      const { userId, orderId, model, promptTokens, completionTokens, costCents } = req.body || {};
      const result = cdb.recordUsage({ userId, orderId, model, promptTokens, completionTokens, costCents });
      res.json({ success: true, data: { id: Number(result.lastInsertRowid) } });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // 手动触发通知队列 flush（也由 server.js 定时执行）
  router.post('/notifications/flush', async (req, res) => {
    try {
      const results = await notifier.processNotifications(req.body?.limit);
      res.json({ success: true, data: results });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get('/refunds', (req, res) => {
    res.json({ success: true, data: cdb.db.prepare(`
      SELECT r.*, u.username FROM refunds r LEFT JOIN users u ON u.id = r.user_id
      ORDER BY r.id DESC LIMIT 100
    `).all() });
  });

  return router;
};
