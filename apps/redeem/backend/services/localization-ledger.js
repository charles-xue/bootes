'use strict';

// 本地化任务成本台账：归集 Lyra→Aquila 译制任务的经营估算成本与 One API 实际调用成本。
// 独立 SQLite；只保存 token_id + order_id 关联，不保存 API Key 明文。
// 估算成本来自可配置费率（Lyra 端算），实际成本来自 usage_detail（usage-sync 回拉的 one-api 日志）。

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const dbPath = process.env.LOCALIZATION_DB_PATH || path.join(__dirname, '../../../data/localization.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS localization_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id VARCHAR(64) NOT NULL,
    task_id VARCHAR(64) NOT NULL,
    source_lang VARCHAR(16),
    target_langs VARCHAR(256) NOT NULL,
    cue_count INTEGER NOT NULL DEFAULT 0,
    est_cost_cents INTEGER NOT NULL DEFAULT 0,
    token_id INTEGER,
    order_id VARCHAR(36),
    owner_user_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(project_id, task_id)
  );
  CREATE INDEX IF NOT EXISTS idx_loc_tasks_project ON localization_tasks(project_id);
`);

function requiredText(value, label, max = 64) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${label}必填`);
  return text.slice(0, max);
}
function cents(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error('成本必须是非负数字');
  return Math.round(n);
}

// 登记一个译制任务（幂等：同 project+task 更新估算与关联）
function upsertTask({
  projectId, taskId, sourceLang, targetLangs, cueCount,
  estCostCny, tokenId, orderId, ownerUserId,
}) {
  const langs = Array.isArray(targetLangs)
    ? targetLangs.map((l) => String(l).trim().toLowerCase()).filter(Boolean)
    : String(targetLangs || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!langs.length) throw new Error('目标语言必填');
  const order = orderId ? requiredText(orderId, '订单号', 36) : null;
  db.prepare(`
    INSERT INTO localization_tasks
      (project_id, task_id, source_lang, target_langs, cue_count, est_cost_cents, token_id, order_id, owner_user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, task_id) DO UPDATE SET
      source_lang=excluded.source_lang, target_langs=excluded.target_langs,
      cue_count=excluded.cue_count, est_cost_cents=excluded.est_cost_cents,
      token_id=excluded.token_id, order_id=excluded.order_id, owner_user_id=excluded.owner_user_id
  `).run(
    requiredText(projectId, '项目 ID'),
    requiredText(taskId, '任务 ID'),
    sourceLang ? String(sourceLang).slice(0, 16) : 'zh',
    langs.join(','),
    Math.max(0, Number(cueCount) || 0),
    cents((estCostCny || 0) * 100),
    tokenId ? Number(tokenId) : null,
    order,
    ownerUserId ? Number(ownerUserId) : null,
  );
  return db.prepare('SELECT * FROM localization_tasks WHERE project_id=? AND task_id=?')
    .get(String(projectId).trim(), String(taskId).trim());
}

function actualCostByOrder(orderId) {
  if (!orderId) return { actualCostCents: 0, requests: 0 };
  try {
    const sync = require('./usage-sync');
    const row = sync.db.prepare(
      'SELECT COALESCE(SUM(cost_cents), 0) AS cost, COUNT(*) AS requests FROM usage_detail WHERE order_id=?'
    ).get(orderId);
    return { actualCostCents: Math.round(row.cost || 0), requests: row.requests || 0 };
  } catch (_) {
    return { actualCostCents: 0, requests: 0 };
  }
}

// 成本台账：每任务估算 + 实际 + 差异；ownerUserId 存在时只返回本人任务。
function report({ ownerUserId = null, projectId = null } = {}) {
  let rows = db.prepare('SELECT * FROM localization_tasks ORDER BY created_at DESC').all();
  if (ownerUserId !== null && ownerUserId !== undefined) {
    rows = rows.filter((r) => r.owner_user_id === Number(ownerUserId));
  }
  if (projectId) rows = rows.filter((r) => r.project_id === String(projectId));
  const items = rows.map((r) => {
    const actual = actualCostByOrder(r.order_id);
    return {
      projectId: r.project_id,
      taskId: r.task_id,
      sourceLang: r.source_lang,
      targetLangs: r.target_langs.split(',').filter(Boolean),
      cueCount: r.cue_count,
      estCostCents: r.est_cost_cents,
      actualCostCents: actual.actualCostCents,
      varianceCents: actual.actualCostCents - r.est_cost_cents,
      requests: actual.requests,
      tokenId: r.token_id,
      orderId: r.order_id,
      createdAt: r.created_at,
      trend: actual.actualCostCents > r.est_cost_cents ? 'over' : actual.actualCostCents > 0 ? 'under' : 'pending',
    };
  });
  const totals = items.reduce((acc, i) => {
    acc.estCostCents += i.estCostCents;
    acc.actualCostCents += i.actualCostCents;
    acc.requests += i.requests;
    acc.tasks += 1;
    return acc;
  }, { tasks: 0, estCostCents: 0, actualCostCents: 0, requests: 0 });
  return {
    items,
    totals,
    disclaimer: '估算成本为按可配置费率计算的经营估算，实际成本来自 One API 用量回拉；均非上游厂商结算账单。',
  };
}

function csv(reportData) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = 'project_id,task_id,source_lang,target_langs,cue_count,est_cost_cny,actual_cost_cny,variance_cny,requests,order_id';
  const lines = reportData.items.map((i) => [
    esc(i.projectId), esc(i.taskId), esc(i.sourceLang), esc(i.targetLangs.join('|')),
    i.cueCount, (i.estCostCents / 100).toFixed(2), (i.actualCostCents / 100).toFixed(2),
    (i.varianceCents / 100).toFixed(2), i.requests, esc(i.orderId),
  ].join(','));
  return [head, ...lines].join('\n');
}

function close() { db.close(); }

module.exports = {
  db, upsertTask, actualCostByOrder, report, csv, close, _dbPath: dbPath,
};
