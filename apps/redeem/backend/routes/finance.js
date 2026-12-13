'use strict';

// 计费额度闭环 + 财务对账导出（独立路由，注入 db/auth，避免触碰并行会话文件）。
// 挂载：app.use('/api/finance', require('./routes/finance')({ db, requireAuth, requireAdmin }));

const express = require('express');
const usage = require('../services/usage-ledger');
const finance = require('../services/finance-report');

module.exports = function createFinanceRouter({ db, requireAuth, requireAdmin }) {
  const router = express.Router();

  // 我的令牌用量（登录，按 user_id 过滤）
  router.get('/usage/me', requireAuth, (req, res) => {
    res.json({ items: usage.listForUser(req.user.id) });
  });

  // 注册/刷新令牌额度基线（管理员，或用户本人凭订单归属）
  router.post('/usage/register', requireAuth, (req, res) => {
    const { tokenId, orderId, remainQuota, alertThreshold } = req.body || {};
    if (!orderId) return res.status(400).json({ error: 'orderId required' });
    const order = db.getOrder(orderId);
    if (!order) return res.status(404).json({ error: 'order not found' });
    if (req.user.role !== 'admin' && order.user_id !== req.user.id) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const row = usage.register({
      tokenId, orderId, userId: order.user_id, remainQuota, alertThreshold,
    });
    res.json(row);
  });

  // 同步剩余额度（管理员；内部定时任务也可直接调 service）
  router.post('/usage/sync', requireAuth, requireAdmin, (req, res) => {
    const { tokenId, orderId, remainQuota, initialQuota } = req.body || {};
    const row = usage.sync({ tokenId, orderId, remainQuota, initialQuota });
    if (!row) return res.status(404).json({ error: 'ledger entry not found' });
    res.json(row);
  });

  router.post('/usage/disable', requireAuth, requireAdmin, (req, res) => {
    const { tokenId, orderId, reason } = req.body || {};
    const row = usage.disable({ tokenId, orderId, reason });
    if (!row) return res.status(404).json({ error: 'ledger entry not found' });
    res.json(row);
  });

  router.get('/usage/alerts', requireAuth, requireAdmin, (req, res) => {
    res.json({ items: usage.listAlerts(Number(req.query.limit) || 100) });
  });

  router.get('/usage/totals', requireAuth, requireAdmin, (_req, res) => {
    res.json(usage.totals());
  });

  // 财务汇总（管理员）
  router.get('/summary', requireAuth, requireAdmin, (_req, res) => {
    res.json(finance.summary(db));
  });

  // 对账 CSV（管理员）
  router.get('/export/daily.csv', requireAuth, requireAdmin, (req, res) => {
    const csv = finance.exportDailyCsv(db, Number(req.query.days) || 30);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="bootes-daily.csv"');
    res.send(csv);
  });

  router.get('/export/orders.csv', requireAuth, requireAdmin, (req, res) => {
    const csv = finance.exportOrdersCsv(
      db, Number(req.query.limit) || 500, req.query.status || null
    );
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="bootes-orders.csv"');
    res.send(csv);
  });

  // 从 One API 自动回拉消费日志 -> 成本账本（管理员手动触发，另有定时任务）
  router.post('/usage/pull', requireAuth, requireAdmin, async (_req, res) => {
    try {
      const usageSync = require('../services/usage-sync');
      const result = await usageSync.syncUsage(db);
      if (result.error) return res.status(503).json({ error: result.error });
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  return router;
};
