'use strict';

// 渠道选择器测试：加权轮询、优先级分层、故障禁用与半开恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelSelector } = require('../services/channel-selector');

test('按优先级分层：高优先级可用时永不选低优先级', () => {
  const sel = new ChannelSelector([
    { id: 'low', priority: 0, weight: 10 },
    { id: 'high', priority: 10, weight: 1 },
  ]);
  for (let i = 0; i < 20; i++) {
    assert.equal(sel.pick().id, 'high');
  }
});

test('高优先级全部故障后下沉到低优先级', () => {
  const sel = new ChannelSelector([
    { id: 'low', priority: 0, weight: 1 },
    { id: 'high', priority: 10, weight: 1 },
  ], { maxErrors: 2 });
  sel.reportFailure('high');
  sel.reportFailure('high'); // 禁用 high
  assert.equal(sel.pick().id, 'low');
});

test('加权轮询按权重比例分配（3:1）', () => {
  let t = 0;
  const sel = new ChannelSelector([
    { id: 'a', priority: 0, weight: 3 },
    { id: 'b', priority: 0, weight: 1 },
  ], { now: () => t });
  const counts = { a: 0, b: 0 };
  for (let i = 0; i < 400; i++) counts[sel.pick().id]++;
  assert.ok(counts.a > counts.b * 2, `a=${counts.a} b=${counts.b} 应约 3:1`);
  assert.ok(counts.b > 50, `低权重也应被选中，b=${counts.b}`);
});

test('禁用与冷却后半开恢复', () => {
  let t = 1000;
  const sel = new ChannelSelector(
    [{ id: 'c1', priority: 0, weight: 1 }],
    { now: () => t, cooldownMs: 500, maxErrors: 1 },
  );
  sel.reportFailure('c1');
  assert.equal(sel.pick(), null, '冷却期内不可用');
  t = 1600; // 冷却结束
  const pick = sel.pick();
  assert.equal(pick.id, 'c1');
  assert.equal(sel.status()[0].halfOpen, true, '恢复探测应进入半开');
  sel.reportSuccess('c1');
  assert.equal(sel.status()[0].halfOpen, false, '成功后退出半开');
  assert.equal(sel.status()[0].disabled, false);
});

test('半开期间再次失败则重新进入冷却', () => {
  let t = 1000;
  const sel = new ChannelSelector(
    [{ id: 'c', priority: 0, weight: 1 }, { id: 'backup', priority: -1, weight: 1 }],
    { now: () => t, cooldownMs: 500, maxErrors: 2 },
  );
  sel.reportFailure('c');
  sel.reportFailure('c');
  t = 1600; // half-open
  assert.equal(sel.pick().id, 'c');
  sel.reportFailure('c'); // 半开探测失败 -> 重新冷却
  assert.equal(sel.pick().id, 'backup');
});

test('enabled=false 的渠道始终不选', () => {
  const sel = new ChannelSelector([
    { id: 'off', priority: 10, weight: 1, enabled: false },
    { id: 'on', priority: 0, weight: 1 },
  ]);
  assert.equal(sel.pick().id, 'on');
  assert.equal(sel.status().find((s) => s.id === 'off').available, false);
});

test('全部渠道不可用时返回 null', () => {
  const sel = new ChannelSelector([{ id: 'x', enabled: false }]);
  assert.equal(sel.pick(), null);
});

test('setChannels 保留已有渠道状态并清理移除的', () => {
  const sel = new ChannelSelector([{ id: 'a' }]);
  sel.reportFailure('a');
  sel.setChannels([{ id: 'a' }, { id: 'b' }]);
  assert.ok(sel.state.has('a'));
  assert.ok(sel.state.has('b'));
  sel.setChannels([{ id: 'b' }]);
  assert.equal(sel.state.has('a'), false);
});

test('reportLatency 被 status 观测到', () => {
  const sel = new ChannelSelector([{ id: 'a' }]);
  sel.reportLatency('a', 321);
  assert.equal(sel.status()[0].lastLatencyMs, 321);
});
