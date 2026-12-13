'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

function fresh(relative) {
  const resolved = require.resolve(relative);
  delete require.cache[resolved];
  return require(relative);
}

test('workspace aggregates token usage and detail cost into a project budget report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-workspace-'));
  process.env.USAGE_DB_PATH = path.join(dir, 'usage.db');
  process.env.SYNC_DB_PATH = path.join(dir, 'sync.db');
  process.env.WORKSPACE_DB_PATH = path.join(dir, 'workspaces.db');
  const usage = fresh('../services/usage-ledger');
  const sync = fresh('../services/usage-sync');
  const store = fresh('../services/workspace-store');

  usage.register({ tokenId: 42, orderId: 'order-1', userId: 7, remainQuota: 1000 });
  usage.sync({ tokenId: 42, orderId: 'order-1', remainQuota: 200, initialQuota: 1000 });
  sync.db.prepare(`INSERT INTO usage_detail
    (log_id, user_id, order_id, model, quota, cost_cents) VALUES (1, 7, 'order-1', 'gpt-test', 750, 125)`).run();

  const org = store.createOrganization({ name: 'AI 产品部', ownerUserId: 1 });
  const project = store.createProject({ orgId: org.id, code: 'sirius', name: 'Sirius', budgetCents: 100, period: 'monthly' });
  store.addMember({ orgId: org.id, userId: 7, displayName: '后端组', role: 'member' });
  store.bindToken({ projectId: project.id, tokenId: 42, orderId: 'order-1' });
  assert.throws(() => store.bindToken({ projectId: project.id, tokenId: 99, orderId: 'missing' }), /尚未登记/);

  const report = store.getReport(org.id);
  assert.equal(report.totals.organizations, 1);
  assert.equal(report.totals.members, 1);
  assert.equal(report.items[0].projects[0].cost_cents, 125);
  assert.equal(report.items[0].projects[0].used_quota, 800);
  assert.equal(report.items[0].projects[0].requests, 1);
  assert.equal(report.items[0].projects[0].budget_status, 'exceeded');
  assert.equal(report.items[0].projects[0].tokens[0].status, 'low');
  assert.equal(store.availableTokens().length, 1);

  store.close();
  sync.close();
  usage.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
