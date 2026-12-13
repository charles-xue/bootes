'use strict';

// 本地化任务成本归集 API：登记译制任务 + 查看成本台账 + 导出 CSV。
// 挂载：app.use('/api/localization-cost', createLocalizationCostRouter({ requireAuth, ledger }));

const express = require('express');

module.exports = function createLocalizationCostRouter({ requireAuth, ledger }) {
  const router = express.Router();

  router.get('/report', requireAuth, (req, res) => {
    const ownerUserId = req.user.role === 'admin' ? null : req.user.id;
    res.json({ success: true, data: ledger.report({ ownerUserId, projectId: req.query.projectId || null }) });
  });

  router.post('/tasks', requireAuth, (req, res) => {
    const b = req.body || {};
    const task = ledger.upsertTask({
      projectId: b.projectId,
      taskId: b.taskId,
      sourceLang: b.sourceLang,
      targetLangs: b.targetLangs,
      cueCount: b.cueCount,
      estCostCny: b.estCostCny,
      tokenId: b.tokenId,
      orderId: b.orderId,
      ownerUserId: req.user.id,
    });
    res.json({ success: true, data: task });
  });

  router.get('/report.csv', requireAuth, (req, res) => {
    const ownerUserId = req.user.role === 'admin' ? null : req.user.id;
    const data = ledger.report({ ownerUserId, projectId: req.query.projectId || null });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="localization-cost.csv"');
    res.send('\ufeff' + ledger.csv(data));
  });

  return router;
};
