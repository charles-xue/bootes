'use strict';

// 用户可见的用量明细（对标 sub2api-relay 的 recent-usage / usage-summary）。
// 独立路由，强制登录且只按 req.user.id 归属，杜绝越权查看他人用量。
// 挂载：app.use('/api/usage-detail', createUsageDetailRouter({ requireAuth, usageSync }));

const express = require('express');

module.exports = function createUsageDetailRouter({ requireAuth, usageSync }) {
  const router = express.Router();

  router.get('/detail', requireAuth, (req, res) => {
    const result = usageSync.listDetail({
      userId: req.user.id,
      model: req.query.model || 'all',
      statusCode: req.query.status || 'all',
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.pageSize) || 20,
    });
    res.json({ success: true, data: result });
  });

  router.get('/summary', requireAuth, (req, res) => {
    res.json({ success: true, data: usageSync.summaryByModel(req.user.id) });
  });

  return router;
};
