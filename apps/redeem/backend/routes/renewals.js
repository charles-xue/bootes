'use strict';

// 订阅自动续费路由。
// 安全约束：本路由工厂默认不注入 chargeFn；即使管理员请求 liveCharging，
// 没有合法支付通道也不会产生任何真实扣款（service 直接返回 error）。

const express = require('express');

module.exports = function createRenewalsRouter({ requireAuth, requireAdmin, svc, chargeFn } = {}) {
  const s = svc || require('../services/subscription-renewal');
  const router = express.Router();

  router.get('/plans', requireAuth, (_req, res) => {
    res.json({
      plans: [
        { id: 'basic', name: '基础版', cycle: 'monthly', amountCents: 2900 },
        { id: 'pro', name: '专业版', cycle: 'monthly', amountCents: 9900 },
        { id: 'yearly', name: '年度版', cycle: 'yearly', amountCents: 89900 },
      ],
      complianceNote: s.COMPLIANCE_NOTE,
    });
  });

  router.get('/report', requireAuth, (req, res) => {
    res.json(s.report(req.user.id));
  });

  router.get('/mandates', requireAuth, (req, res) => {
    res.json({ mandates: s.listMandates(req.user.id) });
  });

  router.post('/mandates', requireAuth, (req, res) => {
    try {
      const { planId, cycle, maxAmountCents, periodCapCents, note } = req.body || {};
      const mandate = s.createMandate({
        userId: req.user.id, planId, cycle, maxAmountCents, periodCapCents, note,
      });
      res.status(201).json({ mandate });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  router.post('/mandates/:id/revoke', requireAuth, (req, res) => {
    try {
      const mandate = s.revokeMandate(Number(req.params.id), req.user.id);
      if (!mandate) return res.status(404).json({ error: '授权不存在' });
      res.json({ mandate });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  router.get('/renewals', requireAuth, (req, res) => {
    res.json({ renewals: s.listRenewals(req.user.id) });
  });

  router.post('/renewals', requireAuth, (req, res) => {
    try {
      const { mandateId, planId, cycle, amountCents, startAt } = req.body || {};
      const renewal = s.createRenewal({
        userId: req.user.id, mandateId, planId, cycle, amountCents, startAt,
      });
      res.status(201).json({ renewal });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  router.post('/renewals/:id/status', requireAuth, (req, res) => {
    try {
      const renewal = s.setRenewalStatus(Number(req.params.id), req.user.id, (req.body || {}).status);
      if (!renewal) return res.status(404).json({ error: '续费计划不存在' });
      res.json({ renewal });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  // 管理员触发批量续费扫描。无 chargeFn 时永远 dry-run。
  router.post('/run', requireAuth, requireAdmin, (req, res) => {
    const opts = { liveCharging: Boolean((req.body || {}).liveCharging) };
    if (opts.liveCharging) opts.chargeFn = chargeFn;
    try {
      const result = s.runRenewals(opts);
      if (result.error) return res.status(400).json(result);
      res.json(result);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  return router;
};
