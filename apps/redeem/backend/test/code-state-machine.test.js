'use strict';

// 兑换码三态状态机测试：active -> pending -> used / 回滚 / 停用 / 超时回收。
const test = require('node:test');
const assert = require('node:assert/strict');
const sm = require('../services/code-state-machine');

test('新码初始为 active', () => {
  const c = sm.newCode();
  assert.equal(c.status, sm.STATUS.ACTIVE);
  assert.equal(c.pendingToken, null);
});

test('正常路径 active -> pending -> used', () => {
  let t = 1000;
  const c = sm.newCode();
  sm.claim(c, 'tok-1', t);
  assert.equal(c.status, sm.STATUS.PENDING);
  assert.equal(c.pendingToken, 'tok-1');
  sm.confirm(c, 'tok-1', 'user-9', t + 50);
  assert.equal(c.status, sm.STATUS.USED);
  assert.equal(c.usedBy, 'user-9');
  assert.equal(c.usedAt, t + 50);
  assert.equal(c.pendingToken, null);
});

test('失败回滚 pending -> active 且记录错误', () => {
  const c = sm.newCode();
  sm.claim(c, 'tok-2', 1000);
  sm.release(c, 'tok-2', '下游发货失败');
  assert.equal(c.status, sm.STATUS.ACTIVE);
  assert.equal(c.pendingToken, null);
  assert.equal(c.lastError, '下游发货失败');
});

test('已 used 的码不能再 claim', () => {
  const c = sm.newCode();
  sm.claim(c, 'tok', 1000);
  sm.confirm(c, 'tok', 'u');
  assert.throws(() => sm.claim(c, 'tok2'), (e) => e.code === 'ALREADY_USED');
});

test('pending 期间重复 claim 被拒绝', () => {
  const c = sm.newCode();
  sm.claim(c, 'tok', 1000);
  assert.throws(() => sm.claim(c, 'tok2'), (e) => e.code === 'ALREADY_PENDING');
});

test('confirm token 不匹配时拒绝（乐观锁）', () => {
  const c = sm.newCode();
  sm.claim(c, 'right', 1000);
  assert.throws(() => sm.confirm(c, 'wrong', 'u'), (e) => e.code === 'TOKEN_MISMATCH');
  assert.equal(c.status, sm.STATUS.PENDING, '失败的 confirm 不应改变状态');
});

test('只有 active/disabled 可互相切换，used 不可变', () => {
  const c = sm.newCode();
  sm.setEnabled(c, false);
  assert.equal(c.status, sm.STATUS.DISABLED);
  assert.throws(() => sm.claim(c, 't'), (e) => e.code === 'DISABLED');
  sm.setEnabled(c, true);
  assert.equal(c.status, sm.STATUS.ACTIVE);

  sm.claim(c, 't', 1000);
  sm.confirm(c, 't', 'u');
  assert.throws(() => sm.setEnabled(c, false), (e) => e.code === 'USED_IMMUTABLE');
});

test('超时回收 pending -> active', () => {
  const c = sm.newCode();
  sm.claim(c, 'tok', 1000);
  sm.reclaimExpired(c, 1000 + 5000, 3000);
  assert.equal(c.status, sm.STATUS.ACTIVE, '超时后应回滚');
  sm.reclaimExpired(c, 1000 + 1000, 3000);
  assert.equal(c.status, sm.STATUS.ACTIVE, '未超时保持 active');
});

test('回滚后可再次 claim 并成功使用', () => {
  const c = sm.newCode();
  sm.claim(c, 'first', 1000);
  sm.release(c, 'first', '临时失败');
  sm.claim(c, 'second', 2000);
  sm.confirm(c, 'second', 'u', 2010);
  assert.equal(c.status, sm.STATUS.USED);
});
