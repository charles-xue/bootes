'use strict';

// AI API 渠道选择器：从 one-api 的渠道模型借鉴「优先级 + 权重 + 状态 + 响应时间」
// 四个维度，做自研的加权选路 + 故障转移，纯内存、无外部依赖。
//
// Bootes 的 redeem 系统负责兑换后发放令牌，但真正调用上游 LLM 时需要一个
// 可插拔的选路器：按优先级分组，高优先级不可用时下沉到低优先级；同组内按
// 权重轮询；渠道报错自动降权/暂时禁用，冷却后半开恢复（half-open）。
//
// 设计原则：
//   - 纯数据 + 显式方法，不读 env、不做网络 I/O，便于单测与嵌入。
//   - 不复制 one-api 代码，只按其行为契约重写。

const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_ERRORS_BEFORE_DISABLE = 3;

/**
 * @typedef {Object} Channel
 * @property {string} id          渠道唯一标识
 * @property {string} [name]      展示名
 * @property {number} [priority]  数值越大优先级越高（默认 0）
 * @property {number} [weight]    同优先级内权重，越大越容易被选中（默认 1）
 * @property {boolean} [enabled]  是否启用（默认 true）
 * @property {number} [responseTime] 最近响应时间 ms，仅用于观测
 */

/**
 * 加权轮询 + 优先级分层 + 故障转移的渠道选择器。
 */
class ChannelSelector {
  /**
   * @param {Channel[]} channels 初始渠道列表
   * @param {Object} [opts]
   * @param {number} [opts.cooldownMs] 故障禁用后的冷却时长
   * @param {number} [opts.maxErrors] 连续错误多少次后禁用
   * @param {Function} [opts.now] 时钟注入（测试用），返回毫秒时间戳
   */
  constructor(channels = [], opts = {}) {
    this.cooldownMs = opts.cooldownMs || DEFAULT_COOLDOWN_MS;
    this.maxErrors = opts.maxErrors || MAX_ERRORS_BEFORE_DISABLE;
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();

    /** @type {Map<string, Object>} id -> runtime state */
    this.state = new Map();
    this.setChannels(channels);
  }

  /** 替换渠道集合；保留仍存在渠道的运行时状态。 */
  setChannels(channels) {
    const seen = new Set();
    for (const c of channels) {
      if (!c || !c.id) continue;
      seen.add(c.id);
      if (!this.state.has(c.id)) {
        this.state.set(c.id, { consecutiveErrors: 0, disabledUntil: 0, halfOpen: false, picks: 0 });
      }
    }
    for (const id of [...this.state.keys()]) {
      if (!seen.has(id)) this.state.delete(id);
    }
    this.channels = channels.filter((c) => c && c.id);
    return this;
  }

  _priority(c) {
    return Number.isFinite(c.priority) ? c.priority : 0;
  }

  _weight(c) {
    const w = Number.isFinite(c.weight) ? c.weight : 1;
    return w > 0 ? w : 1;
  }

  /** 渠道当前是否可选（启用 + 未处于冷却禁用）。 */
  isAvailable(c, at = this.now()) {
    if (c.enabled === false) return false;
    const st = this.state.get(c.id);
    if (!st) return true;
    // 冷却期结束 -> 进入半开状态，允许一次探测流量
    if (st.disabledUntil > 0 && at >= st.disabledUntil) {
      st.halfOpen = true;
      st.disabledUntil = 0;
    }
    if (st.disabledUntil > at) return false;
    return true;
  }

  /** 按优先级分层，返回最高优先级中至少有一个可用渠道的那一层。 */
  _highestAvailableTier(at) {
    const tiers = new Map();
    for (const c of this.channels) {
      if (!this.isAvailable(c, at)) continue;
      const p = this._priority(c);
      if (!tiers.has(p)) tiers.set(p, []);
      tiers.get(p).push(c);
    }
    if (tiers.size === 0) return null;
    const top = Math.max(...tiers.keys());
    return { priority: top, channels: tiers.get(top) };
  }

  /**
   * 选一个渠道。返回渠道对象；全部不可用时返回 null。
   * 同层内按权重做平滑加权轮询（smooth weighted round-robin）。
   */
  pick() {
    const at = this.now();
    const tier = this._highestAvailableTier(at);
    if (!tier) return null;

    // Smooth WRR: 每次累加 weight，选 current 最大的；被选中者减去总权重。
    let total = 0;
    for (const c of tier.channels) total += this._weight(c);
    let best = null;
    let bestScore = -Infinity;
    for (const c of tier.channels) {
      const st = this.state.get(c.id);
      st.current = (st.current || 0) + this._weight(c);
      if (st.current > bestScore) {
        bestScore = st.current;
        best = c;
      }
    }
    if (best) {
      this.state.get(best.id).current -= total;
      this.state.get(best.id).picks += 1;
    }
    return best || null;
  }

  /** 报告一次调用成功：清空连续错误，半开渠道正式恢复。 */
  reportSuccess(id) {
    const st = this.state.get(id);
    if (!st) return;
    st.consecutiveErrors = 0;
    st.disabledUntil = 0;
    st.halfOpen = false;
  }

  /** 报告一次调用失败：累加错误，达到阈值后禁用一个冷却周期。 */
  reportFailure(id) {
    const st = this.state.get(id);
    if (!st) return;
    st.consecutiveErrors += 1;
    if (st.halfOpen || st.consecutiveErrors >= this.maxErrors) {
      st.disabledUntil = this.now() + this.cooldownMs;
      st.halfOpen = false;
      st.consecutiveErrors = 0;
    }
  }

  /** 记录响应时间（ms），仅用于观测/后续调优。 */
  reportLatency(id, ms) {
    const st = this.state.get(id);
    if (!st || !Number.isFinite(ms)) return;
    st.lastLatencyMs = ms;
  }

  /** 当前各渠道运行时状态快照（便于运维查看）。 */
  status() {
    return this.channels.map((c) => {
      const st = this.state.get(c.id) || {};
      return {
        id: c.id,
        name: c.name || c.id,
        priority: this._priority(c),
        weight: this._weight(c),
        enabled: c.enabled !== false,
        available: this.isAvailable(c),
        picks: st.picks || 0,
        consecutiveErrors: st.consecutiveErrors || 0,
        disabled: (st.disabledUntil || 0) > this.now(),
        halfOpen: !!st.halfOpen,
        lastLatencyMs: st.lastLatencyMs ?? null,
      };
    });
  }
}

module.exports = { ChannelSelector };
