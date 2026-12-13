'use strict';

// 订阅自动续费（合规沙箱版）。
//
// 设计原则（重要）：
// 1. 默认 dry-run：runRenewals 只生成续费候选与审计记录，绝不产生真实扣款。
// 2. 实时扣款必须同时满足：opts.liveCharging === true + 调用方注入 chargeFn（合法支付通道）。
//    本模块不内置任何真实扣款逻辑，也不接触余额/支付凭证。
// 3. 授权可撤销、单笔与周期累计金额上限、按 periodKey 幂等、失败留痕、全程审计。
// 4. 只保存 user_id / plan / 金额，不保存 API Key 或支付凭证明文。
//
// 纯计算函数（evaluateMandate / planRenewals / decideCharge / reconcileAttempts）无 I/O，
// 存储函数操作独立 SQLite（RENEWAL_DB_PATH 可注入，便于测试与隔离）。

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const dbPath = process.env.RENEWAL_DB_PATH || path.join(__dirname, '../../../data/renewals.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS renewal_mandates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    plan_id VARCHAR(32) NOT NULL,
    cycle VARCHAR(16) NOT NULL,
    max_amount_cents INTEGER NOT NULL,
    period_cap_cents INTEGER,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    note VARCHAR(256),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    revoked_at DATETIME
  );
  CREATE TABLE IF NOT EXISTS renewals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    mandate_id INTEGER NOT NULL,
    plan_id VARCHAR(32) NOT NULL,
    cycle VARCHAR(16) NOT NULL,
    amount_cents INTEGER NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    next_charge_at DATETIME NOT NULL,
    last_period VARCHAR(32),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS renewal_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    renewal_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    mandate_id INTEGER NOT NULL,
    period VARCHAR(32) NOT NULL,
    mode VARCHAR(16) NOT NULL,
    outcome VARCHAR(16) NOT NULL,
    amount_cents INTEGER NOT NULL DEFAULT 0,
    reason VARCHAR(128),
    detail TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(renewal_id, period, mode)
  );
  CREATE INDEX IF NOT EXISTS idx_renewals_due ON renewals(status, next_charge_at);
  CREATE INDEX IF NOT EXISTS idx_attempts_user ON renewal_attempts(user_id, created_at);
`);

const CYCLES = {
  monthly: { id: 'monthly', label: '每月', days: 30 },
  quarterly: { id: 'quarterly', label: '每季度', days: 90 },
  yearly: { id: 'yearly', label: '每年', days: 365 },
};
const DAY_MS = 86400000;
const COMPLIANCE_NOTE = '合规沙箱：默认 dry-run 不产生真实扣款；实时扣款须显式开启 liveCharging 并注入合法支付通道，且需用户明确、可撤销授权。本记录不保存支付凭证明文。';

function toMs(ts) {
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'number') return ts;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : Date.now();
}
function iso(ms) { return new Date(ms).toISOString(); }
function cents(value, label = '金额') {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) throw new Error(`${label}必须是非负整数分`);
  return n;
}
function requiredText(value, label, max = 64) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${label}必填`);
  return text.slice(0, max);
}

// ---------- 纯计算 ----------

/** 授权有效性：status=active 且无撤销时间。 */
function evaluateMandate(mandate, now = Date.now()) {
  const active = Boolean(mandate) && mandate.status === 'active' && !mandate.revoked_at;
  return {
    valid: active,
    reason: !mandate ? 'missing' : mandate.status !== 'active' ? `status:${mandate.status}` : (mandate.revoked_at ? 'revoked' : 'ok'),
    maxAmountCents: mandate ? cents(mandate.max_amount_cents, '授权上限') : 0,
  };
}

/** 生成账单周期键（同一周期只扣一次）。 */
function periodKey(nextChargeAt) {
  return iso(toMs(nextChargeAt)).slice(0, 10);
}

/** 下一扣款日。 */
function nextChargeAt(fromMs, cycle) {
  const c = CYCLES[cycle];
  if (!c) throw new Error(`未知周期: ${cycle}`);
  return toMs(fromMs) + c.days * DAY_MS;
}

/**
 * 扫描到期续费：仅 status=active 且 next_charge_at <= now。
 * 返回候选（不执行任何扣款）。
 */
function planRenewals(renewals, now = Date.now()) {
  const due = [];
  let skipped = 0;
  for (const r of renewals || []) {
    if (r.status !== 'active' || toMs(r.next_charge_at) > toMs(now)) { skipped++; continue; }
    due.push({
      id: r.id,
      userId: r.user_id,
      mandateId: r.mandate_id,
      planId: r.plan_id,
      cycle: r.cycle,
      amountCents: cents(r.amount_cents, '续费金额'),
      period: periodKey(r.next_charge_at),
      nextChargeAt: iso(toMs(r.next_charge_at)),
    });
  }
  return { due, skipped, evaluated: (renewals || []).length, generatedAt: iso(toMs(now)) };
}

/**
 * 扣款门禁：决定本次续费是否可以进入执行，以及执行模式。
 * live 模式必须显式 opts.liveCharging === true，否则一律降级为 dry-run。
 */
function decideCharge({ mandate, renewal, alreadyCharged = false, chargedThisPeriodCents = 0 }, opts = {}) {
  const evalM = evaluateMandate(mandate);
  const live = opts.liveCharging === true;
  const mode = live ? 'live' : 'dry_run';
  const amount = cents(renewal && renewal.amountCents, '续费金额');
  const blockers = [];
  if (!evalM.valid) blockers.push(`mandate_${evalM.reason}`);
  if (alreadyCharged) blockers.push('duplicate_period');
  if (amount <= 0) blockers.push('zero_amount');
  if (amount > evalM.maxAmountCents) blockers.push('over_per_charge_cap');
  const periodCap = mandate && mandate.period_cap_cents != null ? cents(mandate.period_cap_cents, '周期上限') : null;
  if (periodCap != null && chargedThisPeriodCents + amount > periodCap) blockers.push('over_period_cap');
  return {
    allowed: blockers.length === 0,
    mode,
    amountCents: amount,
    blockers,
    reason: blockers.length ? blockers.join(',') : (live ? 'live_authorized' : 'dry_run_only'),
  };
}

/** 对账汇总：区分 dry-run 预演与真实扣款。 */
function reconcileAttempts(attempts, opts = {}) {
  const rows = attempts || [];
  const live = rows.filter((a) => a.mode === 'live');
  const dry = rows.filter((a) => a.mode === 'dry_run');
  const succeeded = live.filter((a) => a.outcome === 'charged');
  const failed = live.filter((a) => a.outcome === 'failed');
  const dryWould = dry.filter((a) => a.outcome === 'would_charge');
  return {
    totals: {
      attempts: rows.length,
      live: live.length,
      dryRun: dry.length,
      liveCharged: succeeded.length,
      liveFailed: failed.length,
      dryWouldCharge: dryWould.length,
    },
    liveAmountCents: succeeded.reduce((s, a) => s + cents(a.amount_cents, '金额'), 0),
    dryWouldAmountCents: dryWould.reduce((s, a) => s + cents(a.amount_cents, '金额'), 0),
    complianceNote: opts.complianceNote || COMPLIANCE_NOTE,
  };
}

// ---------- 存储 ----------

function createMandate({ userId, planId, cycle, maxAmountCents, periodCapCents, note }) {
  if (!CYCLES[cycle]) throw new Error(`未知周期: ${cycle}`);
  const info = db.prepare(`
    INSERT INTO renewal_mandates (user_id, plan_id, cycle, max_amount_cents, period_cap_cents, status, note)
    VALUES (?, ?, ?, ?, ?, 'active', ?)
  `).run(
    Number(userId), requiredText(planId, '套餐'), cycle,
    cents(maxAmountCents, '单笔授权上限'),
    periodCapCents == null ? null : cents(periodCapCents, '周期累计上限'),
    note ? String(note).slice(0, 256) : null,
  );
  return getMandate(Number(info.lastInsertRowid), Number(userId));
}

function getMandate(id, userId) {
  const row = db.prepare('SELECT * FROM renewal_mandates WHERE id = ? AND user_id = ?').get(Number(id), Number(userId));
  return row || null;
}

function listMandates(userId) {
  return db.prepare('SELECT * FROM renewal_mandates WHERE user_id = ? ORDER BY id DESC').all(Number(userId));
}

function revokeMandate(id, userId) {
  const m = getMandate(id, userId);
  if (!m) throw new Error('授权不存在');
  if (m.status !== 'active') return getMandate(id, userId);
  db.prepare("UPDATE renewal_mandates SET status='revoked', revoked_at=datetime('now') WHERE id = ? AND user_id = ?")
    .run(Number(id), Number(userId));
  // 撤销授权后，其名下未执行的续费计划同步暂停（防止后续扫描继续命中）
  db.prepare("UPDATE renewals SET status='paused' WHERE mandate_id = ? AND user_id = ? AND status='active'")
    .run(Number(id), Number(userId));
  return getMandate(id, userId);
}

function createRenewal({ userId, mandateId, planId, cycle, amountCents, startAt }) {
  const m = getMandate(mandateId, userId);
  if (!m) throw new Error('授权不存在');
  if (!evaluateMandate(m).valid) throw new Error('授权已失效，无法创建续费计划');
  if (!CYCLES[cycle]) throw new Error(`未知周期: ${cycle}`);
  const amount = cents(amountCents, '续费金额');
  if (amount > cents(m.max_amount_cents, '授权上限')) throw new Error('续费金额超过授权单笔上限');
  const start = startAt == null ? Date.now() : toMs(startAt);
  const info = db.prepare(`
    INSERT INTO renewals (user_id, mandate_id, plan_id, cycle, amount_cents, status, next_charge_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?)
  `).run(Number(userId), Number(mandateId), requiredText(planId, '套餐'), cycle, amount, iso(start));
  return getRenewal(Number(info.lastInsertRowid), Number(userId));
}

function getRenewal(id, userId) {
  const row = db.prepare('SELECT * FROM renewals WHERE id = ? AND user_id = ?').get(Number(id), Number(userId));
  return row || null;
}

function listRenewals(userId) {
  return db.prepare('SELECT * FROM renewals WHERE user_id = ? ORDER BY id DESC').all(Number(userId));
}

function allActiveRenewals() {
  return db.prepare("SELECT * FROM renewals WHERE status='active' AND next_charge_at <= datetime('now')").all();
}

function setRenewalStatus(id, userId, status) {
  if (!['active', 'paused', 'cancelled'].includes(status)) throw new Error(`未知状态: ${status}`);
  const r = getRenewal(id, userId);
  if (!r) throw new Error('续费计划不存在');
  db.prepare('UPDATE renewals SET status = ? WHERE id = ? AND user_id = ?').run(status, Number(id), Number(userId));
  return getRenewal(id, userId);
}

function alreadyCharged(renewalId, period) {
  return Boolean(db.prepare(`
    SELECT 1 FROM renewal_attempts
    WHERE renewal_id = ? AND period = ? AND mode = 'live' AND outcome = 'charged' LIMIT 1
  `).get(Number(renewalId), String(period)));
}

function chargedThisPeriod(mandateId, period) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) AS total FROM renewal_attempts
    WHERE mandate_id = ? AND period = ? AND mode = 'live' AND outcome = 'charged'
  `).get(Number(mandateId), String(period));
  return row ? Number(row.total) : 0;
}

/** 记录一次续费尝试；返回 { inserted, row }。UNIQUE 键保证幂等。 */
function recordAttempt({ renewalId, userId, mandateId, period, mode, outcome, amountCents, reason, detail }) {
  if (!['dry_run', 'live'].includes(mode)) throw new Error(`未知模式: ${mode}`);
  if (!['would_charge', 'blocked', 'charged', 'failed', 'skipped'].includes(outcome)) throw new Error(`未知结果: ${outcome}`);
  const info = db.prepare(`
    INSERT OR IGNORE INTO renewal_attempts
      (renewal_id, user_id, mandate_id, period, mode, outcome, amount_cents, reason, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(renewalId), Number(userId), Number(mandateId), String(period), mode, outcome,
    cents(amountCents, '金额'), reason ? String(reason).slice(0, 128) : null,
    detail ? JSON.stringify(detail).slice(0, 2000) : null,
  );
  const row = db.prepare(`
    SELECT * FROM renewal_attempts WHERE renewal_id = ? AND period = ? AND mode = ?
  `).get(Number(renewalId), String(period), mode);
  return { inserted: Number(info.changes) > 0, row };
}

function listAttempts(userId, limit = 100) {
  const safe = Math.max(1, Math.min(Number(limit) || 100, 500));
  return db.prepare('SELECT * FROM renewal_attempts WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(Number(userId), safe);
}

function advanceRenewal(id, period) {
  const r = db.prepare('SELECT * FROM renewals WHERE id = ?').get(Number(id));
  if (!r) return null;
  db.prepare('UPDATE renewals SET last_period = ?, next_charge_at = ? WHERE id = ?')
    .run(String(period), iso(nextChargeAt(toMs(r.next_charge_at), r.cycle)), Number(id));
  return db.prepare('SELECT * FROM renewals WHERE id = ?').get(Number(id));
}

/**
 * 执行续费扫描。默认 dry-run；live 需 opts.liveCharging === true 且注入 chargeFn。
 * chargeFn(ctx) 由调用方提供，返回 { ok, reason }；本模块不内置真实扣款。
 */
function runRenewals(opts = {}) {
  const live = opts.liveCharging === true;
  const chargeFn = typeof opts.chargeFn === 'function' ? opts.chargeFn : null;
  if (live && typeof chargeFn !== 'function') {
    return { error: '实时扣款需要注入合法支付通道 chargeFn', note: COMPLIANCE_NOTE };
  }
  const due = planRenewals(allActiveRenewals(), opts.now || Date.now());
  const results = [];
  for (const r of due.due) {
    const mandate = getMandate(r.mandateId, r.userId);
    const decision = decideCharge(
      {
        mandate,
        renewal: r,
        alreadyCharged: alreadyCharged(r.id, r.period),
        chargedThisPeriodCents: chargedThisPeriod(r.mandate_id, r.period),
      },
      { liveCharging: live },
    );
    if (!decision.allowed) {
      const rec = recordAttempt({
        renewalId: r.id, userId: r.userId, mandateId: r.mandateId, period: r.period,
        mode: decision.mode, outcome: 'blocked', amountCents: 0, reason: decision.reason,
      });
      results.push({ renewalId: r.id, outcome: 'blocked', reason: decision.reason, inserted: rec.inserted });
      continue;
    }
    if (decision.mode === 'dry_run') {
      const rec = recordAttempt({
        renewalId: r.id, userId: r.userId, mandateId: r.mandateId, period: r.period,
        mode: 'dry_run', outcome: 'would_charge', amountCents: decision.amountCents,
        reason: 'dry_run_only', detail: { planId: r.planId, cycle: r.cycle },
      });
      results.push({ renewalId: r.id, outcome: 'would_charge', mode: 'dry_run', inserted: rec.inserted });
      continue;
    }
    // live 模式：调用注入的合法支付通道；失败只记录，不推进周期。
    let result;
    try {
      result = chargeFn({
        userId: r.userId, renewalId: r.id, mandateId: r.mandateId,
        amountCents: r.amountCents, period: r.period, planId: r.planId,
      });
    } catch (err) {
      recordAttempt({
        renewalId: r.id, userId: r.userId, mandateId: r.mandateId, period: r.period,
        mode: 'live', outcome: 'failed', amountCents: r.amountCents,
        reason: String(err && err.message || err).slice(0, 128),
      });
      results.push({ renewalId: r.id, outcome: 'failed' });
      continue;
    }
    const ok = Boolean(result && result.ok);
    const rec = recordAttempt({
      renewalId: r.id, userId: r.userId, mandateId: r.mandateId, period: r.period,
      mode: 'live', outcome: ok ? 'charged' : 'failed', amountCents: r.amountCents,
      reason: ok ? 'charged' : String((result && result.reason) || 'provider_rejected'),
      detail: { externalRef: result && result.externalRef ? String(result.externalRef).slice(0, 64) : undefined },
    });
    if (ok && rec.inserted) {
      // 幂等成功才推进下一扣款日，避免重复周期内二次扣款
      advanceRenewal(r.id, r.period);
    }
    results.push({ renewalId: r.id, outcome: ok ? (rec.inserted ? 'charged' : 'duplicate_skipped') : 'failed', mode: 'live' });
  }
  return {
    scanned: due.evaluated,
    due: due.due.length,
    skipped: due.skipped,
    mode: live ? 'live' : 'dry_run',
    results,
    complianceNote: COMPLIANCE_NOTE,
  };
}

function attemptsFor(userId, limit = 100) {
  const safe = Math.max(1, Math.min(Number(limit) || 100, 500));
  return db.prepare('SELECT * FROM renewal_attempts WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(Number(userId), safe);
}

function report(userId) {
  return {
    mandates: listMandates(userId).map((m) => ({ ...m, evaluation: evaluateMandate(m) })),
    renewals: listRenewals(userId),
    attempts: attemptsFor(userId),
    reconciliation: reconcileAttempts(attemptsFor(userId, 500)),
    complianceNote: COMPLIANCE_NOTE,
  };
}

function close() { try { db.close(); } catch { /* noop */ } }

module.exports = {
  db, CYCLES, COMPLIANCE_NOTE,
  // 纯计算
  toMs, iso, cents, evaluateMandate, periodKey, nextChargeAt,
  planRenewals, decideCharge, reconcileAttempts,
  // 存储与执行
  createMandate, getMandate, listMandates, revokeMandate,
  createRenewal, getRenewal, listRenewals, allActiveRenewals, setRenewalStatus,
  alreadyCharged, chargedThisPeriod, recordAttempt, runRenewals,
  attemptsFor, report, close,
};
