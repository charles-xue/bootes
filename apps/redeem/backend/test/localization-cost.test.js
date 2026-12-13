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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-loc-'));
  process.env.LOCALIZATION_DB_PATH = path.join(dir, 'loc.db');
  process.env.SYNC_DB_PATH = path.join(dir, 'sync.db');
  const sync = fresh('../services/usage-sync');
  const ledger = fresh('../services/localization-ledger');
  return { dir, sync, ledger };
}

test('译制任务登记与成本台账：估算 vs 实际 + 归属隔离', () => {
  const { dir, sync, ledger } = setup();
  try {
    sync.db.prepare(`INSERT INTO usage_detail
      (log_id, user_id, order_id, model, quota, cost_cents) VALUES (1, 7, 'ord-1', 'gpt-test', 500, 80)`).run();

    ledger.upsertTask({
      projectId: 'lyra-p1', taskId: 'task-1', sourceLang: 'zh',
      targetLangs: ['en', 'ja'], cueCount: 20, estCostCny: 1.5,
      tokenId: 42, orderId: 'ord-1', ownerUserId: 7,
    });
    // 幂等：同键更新，不新增
    ledger.upsertTask({
      projectId: 'lyra-p1', taskId: 'task-1', targetLangs: ['en'],
      cueCount: 20, estCostCny: 1.5, orderId: 'ord-1', ownerUserId: 7,
    });

    const mine = ledger.report({ ownerUserId: 7 });
    assert.equal(mine.totals.tasks, 1);
    assert.equal(mine.items[0].estCostCents, 150);
    assert.equal(mine.items[0].actualCostCents, 80);
    assert.equal(mine.items[0].varianceCents, -70);
    assert.equal(mine.items[0].requests, 1);
    assert.deepEqual(mine.items[0].targetLangs, ['en']);
    assert.equal(mine.items[0].trend, 'under');
    assert.match(mine.disclaimer, /非上游厂商结算账单/);

    assert.equal(ledger.report({ ownerUserId: 8 }).totals.tasks, 0);
    const csvText = ledger.csv(mine);
    assert.match(csvText, /project_id,task_id/);
    assert.match(csvText, /lyra-p1/);
  } finally {
    ledger.close(); sync.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 冒烟：report / tasks 路由鉴权与归属', async (t) => {
  const { dir, ledger, sync } = setup();
  const createRouter = fresh('../routes/localization-cost');
  const app = express();
  app.use(express.json());
  const requireAuth = (req, res, next) => { req.user = { id: Number(req.headers['x-user']) || 7, role: req.headers['x-role'] || 'user' }; next(); };
  app.use('/api/localization-cost', createRouter({ requireAuth, ledger }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  t.after(() => { ledger.close(); sync.close(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const post = await fetch(`http://127.0.0.1:${port}/api/localization-cost/tasks`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-user': '7' },
    body: JSON.stringify({ projectId: 'p', taskId: 't', targetLangs: ['en'], cueCount: 3, estCostCny: 0.6, orderId: 'o1' }),
  });
  assert.equal(post.status, 200);

  const report = await (await fetch(`http://127.0.0.1:${port}/api/localization-cost/report`, { headers: { 'x-user': '7' } })).json();
  assert.equal(report.data.totals.tasks, 1);
  const other = await (await fetch(`http://127.0.0.1:${port}/api/localization-cost/report`, { headers: { 'x-user': '9' } })).json();
  assert.equal(other.data.totals.tasks, 0);

  const csvRes = await fetch(`http://127.0.0.1:${port}/api/localization-cost/report.csv`, { headers: { 'x-user': '7' } });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-disposition'), /attachment/);
});
