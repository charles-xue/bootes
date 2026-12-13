'use strict';

// 企业工作空间：组织 / 项目 / 成员 / 预算与既有令牌用量账本的绑定。
// 独立 SQLite，不保存 API Key 明文；order_id + token_id 只用于关联已有凭据和用量。
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const usage = require('./usage-ledger');

const dbPath = process.env.WORKSPACE_DB_PATH || path.join(__dirname, '../../../data/workspaces.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS organizations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name VARCHAR(100) NOT NULL,
    owner_user_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(100) NOT NULL,
    budget_cents INTEGER NOT NULL DEFAULT 0,
    period VARCHAR(20) NOT NULL DEFAULT 'monthly',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(org_id, code)
  );
  CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id INTEGER,
    display_name VARCHAR(100) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'member',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS project_tokens (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    token_id INTEGER,
    order_id VARCHAR(36) NOT NULL,
    bound_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(project_id, order_id)
  );
  CREATE INDEX IF NOT EXISTS idx_workspace_projects_org ON projects(org_id);
  CREATE INDEX IF NOT EXISTS idx_workspace_members_org ON members(org_id);
`);

function requiredText(value, label, max = 100) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${label}必填`);
  return text.slice(0, max);
}
function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error('预算必须是非负数字');
  return Math.round(n);
}

function createOrganization({ name, ownerUserId }) {
  const result = db.prepare('INSERT INTO organizations (name, owner_user_id) VALUES (?, ?)')
    .run(requiredText(name, '组织名称'), Number(ownerUserId));
  return db.prepare('SELECT * FROM organizations WHERE id = ?').get(result.lastInsertRowid);
}
function createProject({ orgId, code, name, budgetCents, period }) {
  const org = db.prepare('SELECT id FROM organizations WHERE id = ?').get(Number(orgId));
  if (!org) throw new Error('组织不存在');
  const normalizedCode = requiredText(code, '项目代码', 50).toLowerCase();
  if (!/^[a-z0-9_-]{2,50}$/.test(normalizedCode)) throw new Error('项目代码仅允许小写字母、数字、下划线和连字符');
  const result = db.prepare(`INSERT INTO projects (org_id, code, name, budget_cents, period) VALUES (?, ?, ?, ?, ?)`)
    .run(Number(orgId), normalizedCode, requiredText(name, '项目名称'), money(budgetCents), period === 'daily' ? 'daily' : 'monthly');
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(result.lastInsertRowid);
}
function addMember({ orgId, userId, displayName, role }) {
  if (!db.prepare('SELECT id FROM organizations WHERE id = ?').get(Number(orgId))) throw new Error('组织不存在');
  const result = db.prepare('INSERT INTO members (org_id, user_id, display_name, role) VALUES (?, ?, ?, ?)')
    .run(Number(orgId), userId ? Number(userId) : null, requiredText(displayName, '成员名称'), ['owner', 'admin', 'member', 'viewer'].includes(role) ? role : 'member');
  return db.prepare('SELECT * FROM members WHERE id = ?').get(result.lastInsertRowid);
}
function bindToken({ projectId, tokenId, orderId }) {
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(Number(projectId))) throw new Error('项目不存在');
  const normalizedOrder = requiredText(orderId, '订单号', 36);
  if (!usage.get(tokenId, normalizedOrder)) throw new Error('令牌尚未登记到用量账本，请先在财务模块登记');
  db.prepare('INSERT OR IGNORE INTO project_tokens (project_id, token_id, order_id) VALUES (?, ?, ?)')
    .run(Number(projectId), tokenId ? Number(tokenId) : null, normalizedOrder);
  return { ok: true, projectId: Number(projectId), tokenId: tokenId ? Number(tokenId) : null, orderId: normalizedOrder };
}
function availableTokens() {
  return usage.db.prepare('SELECT token_id, order_id, user_id, used_quota, remain_quota, status, last_sync_at FROM usage_ledger ORDER BY id DESC').all();
}
function listMembers(orgId) {
  return db.prepare('SELECT * FROM members WHERE org_id = ? ORDER BY id').all(Number(orgId));
}

function costByOrder(orderId) {
  try {
    // Lazy-load to keep organization management independent from One API configuration.
    const sync = require('./usage-sync');
    return sync.db.prepare('SELECT COALESCE(SUM(cost_cents), 0) AS cost, COUNT(*) AS requests FROM usage_detail WHERE order_id = ?').get(orderId);
  } catch (_) {
    return { cost: 0, requests: 0 };
  }
}
function projectReport(project) {
  const bindings = db.prepare('SELECT * FROM project_tokens WHERE project_id = ? ORDER BY order_id').all(project.id);
  let costCents = 0, requests = 0, usedQuota = 0, remainQuota = 0;
  const tokens = bindings.map((binding) => {
    const ledger = usage.get(binding.token_id, binding.order_id);
    const cost = costByOrder(binding.order_id);
    costCents += cost.cost || 0;
    requests += cost.requests || 0;
    usedQuota += ledger?.used_quota || 0;
    remainQuota += ledger?.remain_quota || 0;
    return { ...binding, status: ledger?.status || 'unregistered', used_quota: ledger?.used_quota || 0, remain_quota: ledger?.remain_quota || 0, cost_cents: cost.cost || 0, requests: cost.requests || 0 };
  });
  const utilization = project.budget_cents > 0 ? Math.round((costCents / project.budget_cents) * 1000) / 10 : null;
  return {
    ...project, cost_cents: costCents, requests, used_quota: usedQuota, remain_quota: remainQuota,
    utilization_percent: utilization,
    budget_status: utilization === null ? 'unbudgeted' : utilization >= 100 ? 'exceeded' : utilization >= 80 ? 'warning' : 'healthy',
    tokens,
  };
}
function getReport(orgId = null) {
  const organizations = orgId
    ? db.prepare('SELECT * FROM organizations WHERE id = ?').all(Number(orgId))
    : db.prepare('SELECT * FROM organizations ORDER BY id').all();
  const items = organizations.map((org) => {
    const projects = db.prepare('SELECT * FROM projects WHERE org_id = ? ORDER BY id').all(org.id).map(projectReport);
    const members = listMembers(org.id);
    return {
      ...org, members, projects,
      totals: {
        projects: projects.length, members: members.length,
        budget_cents: projects.reduce((sum, p) => sum + p.budget_cents, 0),
        cost_cents: projects.reduce((sum, p) => sum + p.cost_cents, 0),
        requests: projects.reduce((sum, p) => sum + p.requests, 0),
      },
    };
  });
  return {
    items,
    totals: {
      organizations: items.length,
      projects: items.reduce((sum, o) => sum + o.totals.projects, 0),
      members: items.reduce((sum, o) => sum + o.totals.members, 0),
      budget_cents: items.reduce((sum, o) => sum + o.totals.budget_cents, 0),
      cost_cents: items.reduce((sum, o) => sum + o.totals.cost_cents, 0),
      requests: items.reduce((sum, o) => sum + o.totals.requests, 0),
    },
  };
}
function close() { db.close(); }

module.exports = { db, createOrganization, createProject, addMember, bindToken, availableTokens, listMembers, getReport, close, _dbPath: dbPath };
