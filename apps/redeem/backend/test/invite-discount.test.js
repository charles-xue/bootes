// 邀请折扣下单预览回归测试（对标 sub2api-relay 的 inviteDiscountPercent / buildOrderPreview）。
// 覆盖：开启/关闭折扣、无效码、自邀请拒绝、折扣金额计算、套餐校验。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-invitediscount-'));
process.env.BUSINESS_DB_PATH = path.join(tmp, 'biz.db');

const business = require('../services/business-store');
business.initDatabase();

// 邀请码 -> inviterUserId 的 mock 解析器
const KNOWN = { 'BALICE001': 7, 'BBOB001': 9 };
const resolveInvite = (code) => {
  const id = KNOWN[code];
  return id ? { inviterUserId: id } : null;
};

test.after(() => {
  business.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('默认未开启邀请折扣：填邀请码也被忽略，不计折扣', () => {
  const r = business.previewOrder({
    planCode: 'chatgpt_plus_month', inviteCode: 'BALICE001', userId: 3, resolveInvite,
  });
  assert.equal(r.pricing.originalPrice, 120);
  assert.equal(r.pricing.finalPrice, 120);
  assert.equal(r.invite.applied, false);
  assert.equal(r.invite.rejected, 'disabled');
});

test('开启 10% 折扣后：有效邀请码立减，返回折后价', () => {
  business.setSiteConfig({ invite_enabled: '1', invite_discount_percent: '10' });
  const r = business.previewOrder({
    planCode: 'chatgpt_plus_month', inviteCode: 'BALICE001', userId: 3, resolveInvite,
  });
  assert.equal(r.pricing.originalPrice, 120);
  assert.equal(r.pricing.discountPercent, 10);
  assert.equal(r.pricing.discountAmount, 12);
  assert.equal(r.pricing.finalPrice, 108);
  assert.equal(r.invite.applied, true);
  assert.equal(r.invite.inviterUserId, 7);
  assert.equal(r.invite.rejected, null);
});

test('禁止用自己的邀请码：拒绝且不打折', () => {
  const r = business.previewOrder({
    planCode: 'chatgpt_plus_month', inviteCode: 'BALICE001', userId: 7, resolveInvite,
  });
  assert.equal(r.invite.applied, false);
  assert.equal(r.invite.rejected, 'self');
  assert.equal(r.pricing.finalPrice, 120);
});

test('无效邀请码：拒绝且说明原因', () => {
  const r = business.previewOrder({
    planCode: 'chatgpt_plus_month', inviteCode: 'BNOTEXIST', userId: 3, resolveInvite,
  });
  assert.equal(r.invite.applied, false);
  assert.equal(r.invite.rejected, 'invalid');
  assert.equal(r.pricing.finalPrice, 120);
});

test('不填邀请码：原价，无拒绝标记', () => {
  const r = business.previewOrder({
    planCode: 'chatgpt_plus_month', userId: 3, resolveInvite,
  });
  assert.equal(r.pricing.finalPrice, 120);
  assert.equal(r.invite.applied, false);
  assert.equal(r.invite.rejected, null);
});

test('百分比边界与套餐校验', () => {
  business.setSiteConfig({ invite_discount_percent: '150' }); // 超 100 应被夹到 100
  const full = business.previewOrder({
    planCode: 'api_quota_10', inviteCode: 'BALICE001', userId: 3, resolveInvite,
  });
  assert.equal(full.pricing.finalPrice, 0);
  assert.throws(() => business.previewOrder({
    planCode: 'no_such_plan', inviteCode: 'BALICE001', userId: 3, resolveInvite,
  }), /套餐不存在/);
});

test('邀请折扣配置对前台公开可见', () => {
  const pub = business.getSiteConfig({ publicOnly: true });
  assert.equal(pub.invite_enabled, '1');
  assert.equal(pub.invite_discount_percent, '150');
});
