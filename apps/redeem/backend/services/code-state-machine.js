'use strict';

// 兑换码三态状态机：active -> pending -> used（+ disabled），
// 借鉴 newapi-subscription-redeemer 的「核对/确认」两阶段设计（vendor 参考档案）。
//
// Bootes 现有兑换是同步扣卡->充值，无 pending 预校验态。此模块提供一个可复用的
// 纯状态机：先 claim（占位，发 pending_token），再 confirm（成功 used / 失败回滚 active）。
// pending_token 作为乐观锁，确保只有持有 token 的确认请求能推进状态，防止重复激活。
//
// 纯逻辑、无 DB / 无网络 I / O、无外部依赖，便于单测与嵌入现有兑换流程。

const STATUS = Object.freeze({
  ACTIVE: 'active',
  PENDING: 'pending',
  USED: 'used',
  DISABLED: 'disabled',
});

class StateMachineError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StateMachineError';
    this.code = code;
  }
}

/**
 * 单张兑换码的状态对象。
 * @typedef {Object} CodeState
 * @property {string} status 当前状态
 * @property {string|null} pendingToken pending 占位令牌
 * @property {number|null} pendingAt 占位时间戳(ms)
 * @property {number|null} usedAt 使用时间戳(ms)
 * @property {string|null} usedBy 使用者标识
 * @property {string|null} lastError 最近错误
 */

function newCode() {
  return {
    status: STATUS.ACTIVE,
    pendingToken: null,
    pendingAt: null,
    usedAt: null,
    usedBy: null,
    lastError: null,
  };
}

/**
 * 预校验占位：active -> pending，返回一个一次性 token。
 * 只有 active 可 claim；其它状态拒绝（防止重复兑换）。
 */
function claim(code, token, now = Date.now()) {
  if (code.status === STATUS.PENDING) {
    throw new StateMachineError('ALREADY_PENDING', '兑换码正在处理中，请稍候');
  }
  if (code.status === STATUS.USED) {
    throw new StateMachineError('ALREADY_USED', '兑换码已被使用');
  }
  if (code.status === STATUS.DISABLED) {
    throw new StateMachineError('DISABLED', '兑换码已停用');
  }
  if (!token) {
    throw new StateMachineError('NO_TOKEN', 'claim 需要一次性 token');
  }
  code.status = STATUS.PENDING;
  code.pendingToken = token;
  code.pendingAt = now;
  code.lastError = null;
  return code;
}

/**
 * 确认成功：pending -> used。token 必须与占位时一致（乐观锁）。
 */
function confirm(code, token, usedBy, now = Date.now()) {
  if (code.status !== STATUS.PENDING) {
    throw new StateMachineError('NOT_PENDING', '兑换码不在处理中状态');
  }
  if (token !== code.pendingToken) {
    throw new StateMachineError('TOKEN_MISMATCH', '确认令牌不匹配，可能已被其它请求处理');
  }
  code.status = STATUS.USED;
  code.usedAt = now;
  code.usedBy = usedBy || null;
  code.pendingToken = null;
  code.pendingAt = null;
  code.lastError = null;
  return code;
}

/**
 * 失败回滚：pending -> active，释放占位。token 必须一致。
 */
function release(code, token, errorMessage = '') {
  if (code.status !== STATUS.PENDING) {
    throw new StateMachineError('NOT_PENDING', '兑换码不在处理中状态');
  }
  if (token !== code.pendingToken) {
    throw new StateMachineError('TOKEN_MISMATCH', '确认令牌不匹配');
  }
  code.status = STATUS.ACTIVE;
  code.pendingToken = null;
  code.pendingAt = null;
  code.lastError = String(errorMessage).slice(0, 1000);
  return code;
}

/**
 * 管理员停用 / 启用：只允许 active <-> disabled，且已 used 不可改。
 */
function setEnabled(code, enabled) {
  if (code.status === STATUS.USED) {
    throw new StateMachineError('USED_IMMUTABLE', '已使用的兑换码不可变更状态');
  }
  if (enabled) {
    if (code.status !== STATUS.DISABLED) {
      throw new StateMachineError('INVALID_TRANSITION', '只有 disabled 可启用');
    }
    code.status = STATUS.ACTIVE;
  } else {
    if (code.status !== STATUS.ACTIVE) {
      throw new StateMachineError('INVALID_TRANSITION', '只有 active 可停用');
    }
    code.status = STATUS.DISABLED;
  }
  return code;
}

/**
 * 超时回收：pending 超过 ttlMs 未确认则自动回滚 active（防占位泄漏）。
 */
function reclaimExpired(code, now, ttlMs) {
  if (code.status === STATUS.PENDING && code.pendingAt != null && now - code.pendingAt >= ttlMs) {
    return release(code, code.pendingToken, 'claim 超时自动回收');
  }
  return code;
}

module.exports = {
  STATUS,
  StateMachineError,
  newCode,
  claim,
  confirm,
  release,
  setEnabled,
  reclaimExpired,
};
