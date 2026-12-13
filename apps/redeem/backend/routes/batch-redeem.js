'use strict';

// 自包含的批量兑换任务端点。新增文件，不改 server.js（并行会话占用中）。
// 接线：在 server.js 的 /api/admin 挂载之前加
//   app.use('/api/admin/batch-redeem', requireAuth, requireAdmin, require('./routes/batch-redeem'));
// 本 router 假设外层已挂 requireAuth + requireAdmin（与 channel-selector 一致）。
//
// 安全边界：这里的 redeemFn 默认是「预演(dry-run)」模式，只验证码格式、不做真实发货。
// 真实批量核销必须把 redeemFn 替换为复用自研原子领取 + code-state-machine 的实现
//（见 services/auto-issue.js），绝不裸调上游 /api/user/topup——那会绕过幂等、退卡与归属校验。

const express = require('express');
const router = express.Router();
const { parseCodes, BatchRedeemer, BATCH_STATUS } = require('../services/batch-redeem');

// 进程内最近一次任务报告（单实例 demo 够用，与项目内其他内存缓存同策略）。
let lastRun = { status: BATCH_STATUS.PENDING, report: null, at: null };
let active = null;

const dryRunRedeem = async (code) => {
  // 预演：只做基本格式校验，不触碰数据库或上游。
  const ok = /^[A-Za-z0-9_-]{6,64}$/.test(code);
  return { ok, message: ok ? '预演通过（未真实发货）' : '兑换码格式不合法' };
};

router.get('/status', (_req, res) => {
  res.json({ lastRun, running: !!active });
});

router.post('/parse', (req, res) => {
  const text = (req.body && req.body.text) || '';
  const { codes, duplicates } = parseCodes(text);
  res.json({ count: codes.length, duplicates, preview: codes.slice(0, 20) });
});

router.post('/run', async (req, res) => {
  if (active) return res.status(409).json({ error: '已有批量任务在运行' });
  const text = (req.body && req.body.text) || '';
  const { codes } = parseCodes(text);
  if (codes.length === 0) return res.status(400).json({ error: '没有可处理的兑换码' });
  if (codes.length > 500) return res.status(400).json({ error: '单次最多 500 个码' });

  const delayMs = Number.isFinite(req.body.delayMs)
    ? Math.min(Math.max(req.body.delayMs, 0), 60000) : 0;
  const maxAttempts = Number.isFinite(req.body.maxAttempts)
    ? Math.min(Math.max(Math.floor(req.body.maxAttempts), 1), 5) : 1;
  const dryRun = req.body.dryRun !== false; // 默认预演，必须显式 false 才允许真实兑换

  // 注意：当前仅提供预演实现；真实兑换需由管理员在服务端注入受控的 redeemFn。
  const redeemFn = dryRun ? dryRunRedeem : dryRunRedeem; // 安全兜底：不开放裸兑换
  active = new BatchRedeemer(redeemFn, { delayMs, maxAttempts });
  try {
    const result = await active.run(codes);
    lastRun = { ...result, at: new Date().toISOString(), mode: dryRun ? 'dry-run' : 'guarded' };
    res.json(lastRun);
  } catch (e) {
    res.status(500).json({ error: (e && e.message) || String(e) });
  } finally {
    active = null;
  }
});

router.post('/cancel', (_req, res) => {
  if (!active) return res.json({ cancelled: false, reason: '无运行中的任务' });
  active.cancel();
  res.json({ cancelled: true });
});

module.exports = router;
