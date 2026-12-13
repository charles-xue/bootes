'use strict';

// 运营工具箱路由：8 项能力的 HTTP 端点。纯计算，无 DB 写入。
// 挂载：app.use('/api/ops', createOpsRouter({ requireAuth, requireAdmin }));
// 管理员操作（路由/毛利/审计/发票状态）需 admin；其余登录后可用。

const express = require('express');
const ops = require('../services/ops-toolkit');

module.exports = function createOpsRouter({ requireAuth, requireAdmin }) {
  const router = express.Router();

  // 17. 多上游智能路由选路（管理员）
  router.post('/upstream/select', requireAuth, requireAdmin, (req, res) => {
    const { channels, failedIds, weights } = req.body || {};
    res.json(ops.selectUpstream(channels, failedIds, weights));
  });

  // 18. 分销返佣码（登录）
  router.post('/affiliate/code', requireAuth, (req, res) => {
    const { userId, salt } = req.body || {};
    res.json({ code: ops.makeAffiliateCode(userId || req.user.id, salt) });
  });
  router.post('/affiliate/commission', requireAuth, (req, res) => {
    const { amount, tier } = req.body || {};
    res.json(ops.commission(Number(amount) || 0, tier));
  });

  // 19. 实时限流判定（登录）
  router.post('/ratelimit/check', requireAuth, (req, res) => {
    const { state, nowMs, limit, windowMs } = req.body || {};
    const result = ops.rateLimit(state || {}, Number(nowMs) || Date.now(), Number(limit) || 60, Number(windowMs) || 60000);
    const { state: nextState, ...rest } = result;
    res.json({ ...rest, nextState });
  });

  // 20. 毛利看板（管理员）
  router.post('/margin', requireAuth, requireAdmin, (req, res) => {
    res.json(ops.marginDashboard(req.body && req.body.rows));
  });

  // 37. 开发者门户示例（登录）
  router.get('/developer-portal', requireAuth, (req, res) => {
    res.json(ops.developerPortal(process.env.API_BASE_URL, req.query.token || '<YOUR_TOKEN>'));
  });

  // 38. 发票状态迁移 + CSV（管理员）
  router.post('/invoice/transition', requireAuth, requireAdmin, (req, res) => {
    const { current, action } = req.body || {};
    res.json(ops.invoiceStateMachine(current, action));
  });
  router.post('/invoice/csv', requireAuth, requireAdmin, (req, res) => {
    const csv = ops.invoicesCsv(req.body && req.body.invoices);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.send('\uFEFF' + csv);
  });

  // 39. 订阅套餐查询（登录）
  router.get('/plans', requireAuth, (req, res) => {
    res.json({ plans: ops.PLANS });
  });
  router.post('/subscription/status', requireAuth, (req, res) => {
    const { planId, startDate, nowMs } = req.body || {};
    res.json(ops.subscriptionStatus(planId, startDate, Number(nowMs) || Date.now()));
  });

  // 40. 审计日志（管理员）
  router.post('/audit/entry', requireAuth, requireAdmin, (req, res) => {
    const { actor, action, target, detail } = req.body || {};
    res.json(ops.auditEntry(actor || req.user.id, action, target, detail));
  });
  router.post('/audit/filter', requireAuth, requireAdmin, (req, res) => {
    const { entries, actor, action } = req.body || {};
    res.json({ entries: ops.filterAudit(entries, actor, action) });
  });

  return router;
};
