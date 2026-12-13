'use strict';

// 订阅额度周期重置（sub2api 架构思路，仅看设计）。
// 把"固定总额度"升级为"按周期自动补满"：日/周/月窗口、用量封顶、到期判定、批量重置计划。
// 纯函数、无 I/O：调用方传入额度状态与当前时间，本模块只算结果，不改数据库、不裸调上游。

const CYCLES = {
  daily: { id: 'daily', label: '每日重置', seconds: 86400 },
  weekly: { id: 'weekly', label: '每周重置', seconds: 7 * 86400 },
  monthly: { id: 'monthly', label: '每月重置', seconds: 30 * 86400 },
};

function cycleCatalog() {
  return Object.values(CYCLES).map((c) => ({ ...c }));
}

function toMs(ts) {
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'number') return ts;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : Date.now();
}

/**
 * 计算下一个重置时刻（UTC）。
 * daily: 次日 00:00 UTC; weekly: 下周一 00:00; monthly: 下月 1 日 00:00。
 * 简化为按窗口长度推进（周期固定、边界确定），与常见订阅账单周期一致。
 */
function nextResetAt(now, cycle, anchor) {
  const period = CYCLES[cycle];
  if (!period) throw new Error(`unknown cycle: ${cycle}`);
  const base = anchor == null ? toMs(now) : toMs(anchor);
  const step = period.seconds * 1000;
  const elapsed = toMs(now) - base;
  const periods = Math.max(0, Math.floor(elapsed / step));
  return base + (periods + 1) * step;
}

/** 距离下次重置还有多少秒。 */
function secondsUntilReset(now, cycle, anchor) {
  return Math.max(0, Math.round((nextResetAt(now, cycle, anchor) - toMs(now)) / 1000));
}

/**
 * 评估单个额度状态是否需要重置。
 * state: { id, cycle, limit, used, periodAnchor, lastResetAt, enabled }
 * 返回 { id, needReset, remaining, exhausted, nextResetAt, secondsLeft, cappedUsed }
 */
function evaluate(state, now = Date.now()) {
  const cycle = CYCLES[state.cycle] ? state.cycle : 'daily';
  const limit = Math.max(0, Number(state.limit) || 0);
  let used = Math.max(0, Number(state.used) || 0);
  const anchor = state.periodAnchor != null ? toMs(state.periodAnchor) : null;
  const lastReset = state.lastResetAt != null ? toMs(state.lastResetAt) : null;

  // 封顶：用量不允许超过额度（防止上游计量异常导致负数剩余）。
  const cappedUsed = Math.min(used, limit);
  const exhausted = limit > 0 && cappedUsed >= limit;

  // 到期判定：当前时间已越过（锚点/上次重置）之后的下一个周期边界即触发重置。
  const ref = lastReset != null ? lastReset : anchor;
  let needReset = false;
  if (ref != null) {
    const step = CYCLES[cycle].seconds * 1000;
    needReset = toMs(now) - ref >= step;
  }
  const nextAt = nextResetAt(now, cycle, anchor != null ? anchor : (lastReset != null ? lastReset : undefined));
  const secondsLeft = secondsUntilReset(now, cycle, anchor != null ? anchor : (lastReset != null ? lastReset : undefined));

  return {
    id: state.id,
    needReset,
    remaining: Math.max(0, limit - cappedUsed),
    exhausted,
    nextResetAt: new Date(nextAt).toISOString(),
    secondsLeft,
    cappedUsed,
    limit,
    cycle,
    enabled: state.enabled !== false,
  };
}

/**
 * 批量生成重置计划：只对到期且启用的条目产出 action。
 * 返回 { actions: [{id, cycle, resetTo}], skipped: number, evaluated: number }
 */
function planResets(states, now = Date.now()) {
  const actions = [];
  let skipped = 0;
  for (const s of states || []) {
    const ev = evaluate(s, now);
    if (!ev.enabled) { skipped++; continue; }
    if (ev.needReset) {
      actions.push({ id: s.id, cycle: ev.cycle, resetTo: Math.max(0, Number(s.limit) || 0), reason: 'period_elapsed' });
    } else {
      skipped++;
    }
  }
  return { actions, skipped, evaluated: (states || []).length, generatedAt: new Date(toMs(now)).toISOString() };
}

/** 预演消费：检查一次请求能否扣减，不实际改状态。 */
function checkQuota(state, amount, now = Date.now()) {
  const ev = evaluate(state, now);
  const cost = Math.max(0, Number(amount) || 0);
  const allowed = ev.enabled && !ev.needReset && !ev.exhausted && ev.remaining >= cost;
  return {
    allowed,
    reason: !ev.enabled ? 'disabled'
      : ev.needReset ? 'needs_reset'
      : ev.exhausted ? 'exhausted'
      : ev.remaining < cost ? 'insufficient' : 'ok',
    remaining: ev.remaining,
    cost,
  };
}

module.exports = {
  CYCLES,
  cycleCatalog,
  nextResetAt,
  secondsUntilReset,
  evaluate,
  planResets,
  checkQuota,
};
