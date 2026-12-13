'use strict';

// 数据治理路由：备份恢复、渠道对账、用户数据导出与注销、配置版本回滚。
// 挂载：app.use('/api/steward', createStewardRouter({ requireAuth, requireAdmin }));

const express = require('express');
const steward = require('../services/data-steward');

module.exports = function createStewardRouter({ requireAuth, requireAdmin }) {
  const router = express.Router();

  // 57. 备份清单与恢复计划（管理员）
  router.post('/backup/manifest', requireAuth, requireAdmin, (req, res) => {
    const { tables, options } = req.body || {};
    res.json(steward.backupManifest(tables || [], options || {}));
  });
  router.post('/backup/restore-plan', requireAuth, requireAdmin, (req, res) => {
    try {
      const { manifest, options } = req.body || {};
      res.json(steward.restorePlan(manifest, options || {}));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // 58. 渠道对账导出（管理员）
  router.post('/reconciliation', requireAuth, requireAdmin, (req, res) => {
    const { orders, channels } = req.body || {};
    res.json(steward.channelReconciliation(orders || [], channels || []));
  });

  // 59. 用户数据导出与注销（登录用户查自己；管理员可带 userId）
  router.post('/user/export', requireAuth, (req, res) => {
    const { userId, collections } = req.body || {};
    res.json(steward.exportUserData(userId || (req.user && req.user.id), collections || {}));
  });
  router.post('/user/erasure-plan', requireAuth, (req, res) => {
    try {
      const { userId, collections, options } = req.body || {};
      res.json(steward.erasurePlan(userId || (req.user && req.user.id), collections || {}, options || {}));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // 60. 配置快照 diff 与回滚（管理员）
  router.post('/config/snapshot', requireAuth, requireAdmin, (req, res) => {
    const { config, label } = req.body || {};
    res.json(steward.snapshotConfig(config || {}, label || ''));
  });
  router.post('/config/diff', requireAuth, requireAdmin, (req, res) => {
    const { from, to } = req.body || {};
    res.json(steward.configDiff(from || {}, to || {}));
  });
  router.post('/config/rollback-plan', requireAuth, requireAdmin, (req, res) => {
    const { current, target } = req.body || {};
    res.json(steward.rollbackPlan(current || {}, target || {}));
  });

  return router;
};
