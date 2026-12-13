'use strict';

// 额度提醒路由：用户管理自己的提醒偏好与历史；管理员可手动触发扫描。
// 所有用户数据均从 req.user.id 取，绝不接受请求体传入的 user_id（防越权）。

const express = require('express');

module.exports = function createReminderRouter({ requireAuth, requireAdmin, reminders, usageLedger, cdb, notifier }) {
  const router = express.Router();

  router.get('/prefs', requireAuth, (req, res) => {
    try {
      res.json({
        success: true,
        data: { ...reminders.getPrefs(req.user.id), available: reminders.channelAvailability() }
      });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  router.put('/prefs', requireAuth, (req, res) => {
    try {
      const { enabled, threshold, channel, recipient } = req.body || {};
      const saved = reminders.setPrefs(req.user.id, { enabled, threshold, channel, recipient });
      res.json({ success: true, data: saved });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/history', requireAuth, (req, res) => {
    try {
      res.json({ success: true, data: reminders.history(req.user.id, Number(req.query.limit) || 50) });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  // 管理员手动扫描告警并对用户入队通知（定时任务也走同一函数）
  router.post('/scan', requireAuth, requireAdmin, async (req, res) => {
    try {
      const result = reminders.processAlerts({ usageLedger, cdb, notifier }, { limit: Number(req.body?.limit) || 100 });
      const flushed = await notifier.processNotifications(100);
      res.json({ success: true, data: { ...result, flushed: flushed.length } });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  return router;
};
