'use strict';

// 批量兑换调度器测试：解析去重、限频、失败统计、重试、取消、结果报告。
const test = require('node:test');
const assert = require('node:assert/strict');
const br = require('../services/batch-redeem');

test('parseCodes 去空行/注释/去重并保持顺序', () => {
  const text = 'AAA\n\n# comment\nBBB\nAAA\n CCC \n';
  const { codes, duplicates } = br.parseCodes(text);
  assert.deepEqual(codes, ['AAA', 'BBB', 'CCC']);
  assert.deepEqual(duplicates, ['AAA']);
});

test('parseCodes 非字符串返回空', () => {
  assert.deepEqual(br.parseCodes(null), { codes: [], duplicates: [] });
});

test('throttleWait 首任务不等待', () => {
  assert.equal(br.throttleWait(1, 180000), 0);
  assert.equal(br.throttleWait(2, 180000), 180000);
  assert.equal(br.throttleWait(2, 0), 0);
});

test('buildReport 统计成功/失败与成功率', () => {
  const results = [
    { code: 'A', ok: true, message: '', attempts: 1 },
    { code: 'B', ok: false, message: '已用', attempts: 2 },
  ];
  const rep = br.buildReport(results);
  assert.equal(rep.total, 2);
  assert.equal(rep.succeeded, 1);
  assert.equal(rep.failed, 1);
  assert.equal(rep.successRate, 0.5);
  assert.equal(rep.failures[0].code, 'B');
  assert.equal(rep.failures[0].attempts, 2);
});

test('批量执行全部成功', async () => {
  const redeemer = new br.BatchRedeemer(async (code) => ({ ok: true, message: 'ok ' + code }));
  const r = await redeemer.run(['A', 'B', 'C']);
  assert.equal(r.status, br.BATCH_STATUS.DONE);
  assert.equal(r.report.succeeded, 3);
  assert.equal(r.report.successRate, 1);
});

test('部分失败的统计正确', async () => {
  const redeemer = new br.BatchRedeemer(async (code) =>
    code === 'BAD' ? { ok: false, message: '兑换码无效' } : { ok: true, message: 'ok' }
  );
  const r = await redeemer.run(['A', 'BAD', 'C']);
  assert.equal(r.report.succeeded, 2);
  assert.equal(r.report.failed, 1);
  assert.equal(r.report.failures[0].message, '兑换码无效');
});

test('redeemFn 抛异常视为失败而非崩溃', async () => {
  const redeemer = new br.BatchRedeemer(async (code) => {
    if (code === 'ERR') throw new Error('网络断开');
    return { ok: true, message: 'ok' };
  });
  const r = await redeemer.run(['ERR', 'OK']);
  assert.equal(r.report.failed, 1);
  assert.equal(r.report.failures[0].message, '网络断开');
});

test('失败重试：成功即停止', async () => {
  let calls = 0;
  const redeemer = new br.BatchRedeemer(
    async () => {
      calls++;
      return calls < 3 ? { ok: false, message: '限流' } : { ok: true, message: 'ok' };
    },
    { maxAttempts: 4, delayMs: 0 }
  );
  const r = await redeemer.run(['A']);
  assert.equal(r.report.succeeded, 1);
  assert.equal(r.report.details[0].attempts, 3);
  assert.equal(calls, 3);
});

test('限频调用 sleep 且次数为 n-1', async () => {
  const sleeps = [];
  const redeemer = new br.BatchRedeemer(
    async (code) => ({ ok: true, message: code }),
    { delayMs: 100, sleep: async (ms) => sleeps.push(ms) }
  );
  await redeemer.run(['A', 'B', 'C']);
  assert.deepEqual(sleeps, [100, 100]);
});

test('进度回调按任务触发', async () => {
  const seen = [];
  const redeemer = new br.BatchRedeemer(
    async (code) => ({ ok: true, message: code }),
    { onProgress: (done, total) => seen.push([done, total]) }
  );
  await redeemer.run(['A', 'B']);
  assert.deepEqual(seen, [[1, 2], [2, 2]]);
});

test('中途取消停止后续任务', async () => {
  let calls = 0;
  const redeemer = new br.BatchRedeemer(
    async (code) => {
      calls++;
      if (calls === 1) redeemer.cancel();
      return { ok: true, message: code };
    },
    { delayMs: 0 }
  );
  const r = await redeemer.run(['A', 'B', 'C']);
  assert.equal(r.status, br.BATCH_STATUS.CANCELLED);
  assert.equal(r.report.total, 1);
  assert.equal(calls, 1);
});

test('构造参数校验', () => {
  assert.throws(() => new br.BatchRedeemer(null), (e) => e.code === 'INVALID_REDEEM_FN');
});
