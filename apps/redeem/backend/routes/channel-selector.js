'use strict';

// 自包含的渠道选路端点。新增文件，不改 server.js（并行会话占用中）。
// 接线方式：在 server.js 加
//   app.use('/api/admin/channel-selector', require('./routes/channel-selector'));
// 本 router 假设外层已挂 requireAuth + requireAdmin（与 channel.js 一致）。

const express = require('express');
const router = express.Router();
const { ChannelSelector } = require('../services/channel-selector');

// 进程内单例选择器；渠道集合可由管理员接口热替换。
let selector = new ChannelSelector([
  { id: 'primary', name: '主通道', priority: 10, weight: 3 },
  { id: 'backup', name: '备用通道', priority: 0, weight: 1 },
]);

router.get('/status', (_req, res) => {
  res.json({ channels: selector.status() });
});

router.post('/configure', (req, res) => {
  const channels = req.body && req.body.channels;
  if (!Array.isArray(channels) || channels.length === 0) {
    return res.status(400).json({ error: 'channels 必须是非空数组' });
  }
  const opts = {};
  if (Number.isFinite(req.body.cooldownMs)) opts.cooldownMs = req.body.cooldownMs;
  if (Number.isFinite(req.body.maxErrors)) opts.maxErrors = req.body.maxErrors;
  selector = new ChannelSelector(channels, opts);
  res.json({ channels: selector.status() });
});

router.post('/pick', (_req, res) => {
  const channel = selector.pick();
  if (!channel) {
    return res.status(503).json({ error: '没有可用渠道', channels: selector.status() });
  }
  res.json({ picked: { id: channel.id, name: channel.name, priority: channel.priority } });
});

router.post('/report/:id/:result', (req, res) => {
  const { id, result } = req.params;
  if (result === 'success') selector.reportSuccess(id);
  else if (result === 'failure') selector.reportFailure(id);
  else return res.status(400).json({ error: 'result 只能是 success 或 failure' });
  res.json({ channels: selector.status() });
});

module.exports = router;
