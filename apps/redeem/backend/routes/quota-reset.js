'use strict';

// 订阅额度周期重置分析端点（只读预演，不实际改额度、不裸调上游）。
// 管理员鉴权由 server.js 的挂载链提供。示例数据可用，真实场景由调用方注入 subkey/usage 状态。

const express = require('express');
const qr = require('../services/quota-reset');

const router = express.Router();

// 默认示例：展示三种周期的额度状态。真实接入时替换为 subkey-store 的列表映射。
const SAMPLE_STATES = [
  { id: 'daily-key-1', cycle: 'daily', limit: 1000, used: 320, periodAnchor: '2026-12-13T00:00:00Z' },
  { id: 'weekly-key-1', cycle: 'weekly', limit: 5000, used: 4800, lastResetAt: '2026-12-08T00:00:00Z' },
  { id: 'monthly-key-1', cycle: 'monthly', limit: 20000, used: 20000, lastResetAt: '2026-11-14T00:00:00Z' },
];

function statesFromRequest(body) {
  if (Array.isArray(body.states) && body.states.length) return body.states.slice(0, 500);
  return SAMPLE_STATES;
}

router.get('/catalog', (req, res) => {
  res.json({ cycles: qr.cycleCatalog(), note: '日/周/月周期，用量封顶、到期判定、批量重置计划；纯分析不实际改额度' });
});

router.post('/evaluate', (req, res) => {
  const states = statesFromRequest(req.body || {});
  const now = req.body && req.body.now ? req.body.now : Date.now();
  res.json({ rows: states.map((s) => qr.evaluate(s, now)) });
});

router.post('/plan', (req, res) => {
  const states = statesFromRequest(req.body || {});
  const now = req.body && req.body.now ? req.body.now : Date.now();
  res.json(qr.planResets(states, now));
});

router.post('/check', (req, res) => {
  const { state, amount = 1, now } = req.body || {};
  if (!state) return res.status(400).json({ error: 'state is required' });
  res.json(qr.checkQuota(state, amount, now || Date.now()));
});

module.exports = router;
