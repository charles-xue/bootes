'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const http = require('node:http');

function fresh(relative) {
  const resolved = require.resolve(relative);
  delete require.cache[resolved];
  return require(relative);
}
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-renew-'));
  process.env.RENEWAL_DB_PATH = path.join(dir, 'renewal.db');
  return { dir, svc: fresh('../services/subscription-renewal') };
}

test('纯计算：授权有效性 / 周期键 / 到期扫描', () => {
  const { dir, svc } = setup();
  try {
    assert.equal(svc.evaluateMandate({ status: 'active', max_amount_cents: 9900 }).valid, true);
    assert.equal(svc.evaluateMandate({ status: 'revoked', max_amount_cents: 9900 }).valid, false);
    assert.equal(svc.evaluateMandate({ status: 'active', revoked_at: '2026-01-01', max_amount_cents: 9900 }).valid, false);
    assert.equal(svc.evaluateMandate(null).valid, false);

    assert.equal(svc.periodKey('2026-12-13T00:00:00.000Z'), '2026-12-13');
    const now = Date.parse('2026-12-13T10:00:00Z');
    const plan = svc.planRenewals([
      { id: 1, user_id: 1, mandate_id: 1, plan_id: 'pro', cycle: 'monthly', amount_cents: 9900, status: 'active', next_charge_at: '2026-12-13T00:00:00.000Z' },
      { id: 2, user_id: 1, mandate_id: 1, plan_id: 'pro', cycle: 'monthly', amount_cents: 9900, status: 'active', next_charge_at: '2027-01-12T00:00:00.000Z' },
      { id: 3, user_id: 1, mandate_id: 1, plan_id: 'pro', cycle: 'monthly', amount_cents: 9900, status: 'paused', next_charge_at: '2026-12-01T00:00:00.000Z' },
    ], now);
    assert.equal(plan.due.length, 1);
    assert.equal(plan.due[0].id, 1);
    assert.equal(plan.due[0].period, '2026-12-13');
    assert.equal(plan.skipped, 2);
  } finally { svc.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('扣款门禁：默认 dry-run、超额拦截、幂等、周期上限、live 需显式开关', () => {
  const { dir, svc } = setup();
  try {
    const mandate = { status: 'active', max_amount_cents: 9900, period_cap_cents: 15000 };
    const renewal = { amountCents: 9900, period: '2026-12-13' };

    let d = svc.decideCharge({ mandate, renewal }, {});
    assert.equal(d.mode, 'dry_run');
    assert.equal(d.allowed, true);

    d = svc.decideCharge({ mandate, renewal }, { liveCharging: true });
    assert.equal(d.mode, 'live');
    assert.equal(d.allowed, true);

    // 超过单笔授权上限
    d = svc.decideCharge({ mandate, renewal: { amountCents: 10000 } }, { liveCharging: true });
    assert.equal(d.allowed, false);
    assert.ok(d.blockers.includes('over_per_charge_cap'));

    // 重复周期
    d = svc.decideCharge({ mandate, renewal, alreadyCharged: true }, {});
    assert.equal(d.allowed, false);
    assert.ok(d.blockers.includes('duplicate_period'));

    // 周期累计超限
    d = svc.decideCharge({ mandate, renewal, chargedThisPeriodCents: 9900 }, {});
    assert.equal(d.allowed, false);
    assert.ok(d.blockers.includes('over_period_cap'));

    // 授权撤销
    d = svc.decideCharge({ mandate: { ...mandate, status: 'revoked' }, renewal }, {});
    assert.equal(d.allowed, false);
    assert.ok(d.blockers.some((b) => b.startsWith('mandate_')));
  } finally { svc.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('端到端：默认 dry-run 不扣真实通道；live 幂等且失败不推进', () => {
  const { dir, svc } = setup();
  try {
    const past = new Date(Date.now() - 86400000).toISOString();
    const m = svc.createMandate({ userId: 7, planId: 'pro', cycle: 'monthly', maxAmountCents: 9900, periodCapCents: 9900 });
    const r = svc.createRenewal({ userId: 7, mandateId: m.id, planId: 'pro', cycle: 'monthly', amountCents: 9900, startAt: past });

    // 1) 默认 dry-run：无 chargeFn，不产生 live 记录，周期不推进
    const dry = svc.runRenewals({ now: Date.now() });
    assert.equal(dry.mode, 'dry_run');
    assert.equal(dry.due, 1);
    assert.equal(dry.results[0].outcome, 'would_charge');
    assert.equal(svc.getRenewal(r.id, 7).last_period, null);
    assert.equal(svc.report(7).reconciliation.totals.liveCharged, 0);

    // 2) live 未注入通道：直接拒绝
    const noChannel = svc.runRenewals({ liveCharging: true });
    assert.ok(noChannel.error);

    // 3) live 注入通道：成功扣款并推进周期；重复运行因幂等被跳过
    let calls = 0;
    const chargeFn = () => { calls++; return { ok: true }; };
    const live = svc.runRenewals({ liveCharging: true, chargeFn, now: Date.now() });
    assert.equal(live.mode, 'live');
    assert.equal(live.results[0].outcome, 'charged');
    assert.equal(calls, 1);
    assert.ok(svc.getRenewal(r.id, 7).last_period);
    assert.equal(svc.getRenewal(r.id, 7).status, 'active');

    // 周期已推进到未来，再扫描不再到期
    const again = svc.runRenewals({ liveCharging: true, chargeFn, now: Date.now() });
    assert.equal(again.due, 0);

    const report = svc.report(7);
    assert.equal(report.reconciliation.totals.liveCharged, 1);
    assert.equal(report.reconciliation.liveAmountCents, 9900);
    assert.match(report.complianceNote, /dry-run/);
  } finally { svc.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('授权撤销同步暂停续费计划；失败尝试留痕且金额上限生效', () => {
  const { dir, svc } = setup();
  try {
    const past = new Date(Date.now() - 86400000).toISOString();
    const m = svc.createMandate({ userId: 9, planId: 'basic', cycle: 'monthly', maxAmountCents: 2900 });
    const r = svc.createRenewal({ userId: 9, mandateId: m.id, planId: 'basic', cycle: 'monthly', amountCents: 2900, startAt: past });

    // 失败通道：outcome=failed，不推进
    const failing = svc.runRenewals({ liveCharging: true, chargeFn: () => { throw new Error('upstream timeout'); }, now: Date.now() });
    assert.equal(failing.results[0].outcome, 'failed');
    assert.equal(svc.getRenewal(r.id, 9).last_period, null);

    svc.revokeMandate(m.id, 9);
    assert.equal(svc.getMandate(m.id, 9).status, 'revoked');
    assert.equal(svc.getRenewal(r.id, 9).status, 'paused');
    assert.equal(svc.runRenewals({ now: Date.now() }).due, 0);

    assert.throws(() => svc.createRenewal({ userId: 9, mandateId: 999, planId: 'basic', cycle: 'monthly', amountCents: 100 }), /授权不存在/);
  } finally { svc.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('HTTP 冒烟：报告与计划查询需鉴权、按用户隔离', async (t) => {
  const { dir, svc } = setup();
  const createRouter = fresh('../routes/renewals');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 7, role: 'user' }; next(); });
  const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'unauthorized' }));
  const requireAdmin = (req, res, next) => (req.user && req.user.role === 'admin' ? next() : res.status(403).json({ error: 'forbidden' }));
  app.use('/api/renewals', createRouter({ requireAuth, requireAdmin, svc }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  t.after(() => { server.close(); svc.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const plans = await fetch(`http://127.0.0.1:${port}/api/renewals/plans`).then((r) => r.json());
  assert.ok(Array.isArray(plans.plans) && plans.plans.length >= 2);

  const m = svc.createMandate({ userId: 7, planId: 'pro', cycle: 'monthly', maxAmountCents: 9900 });
  const report = await fetch(`http://127.0.0.1:${port}/api/renewals/report`).then((r) => r.json());
  assert.equal(report.mandates.length, 1);
  assert.equal(report.mandates[0].id, m.id);
  assert.match(report.complianceNote, /dry-run/);

  const other = await fetch(`http://127.0.0.1:${port}/api/renewals/mandates/999999/revoke`, { method: 'POST' });
  assert.equal(other.status, 400); // 不存在的授权返回 400，不会误伤其他用户数据
});
