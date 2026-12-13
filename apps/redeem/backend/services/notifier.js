'use strict';

// 通知渠道抽象：log（默认，永远可用）、telegram、email webhook。
// 只依赖 Node 内置 fetch；外部渠道未配置时明确标记失败，不静默吞掉。

const commerce = require('./commerce-db');

const EVENT_LABELS = {
  order_completed: '兑换成功',
  order_failed: '兑换失败',
  refund_to_balance: '退款已到余额',
  subscription_created: '订阅已开通',
  subscription_expired: '订阅已到期',
  referral_reward: '邀请返佣到账'
};

async function deliver(notification) {
  const payload = notification.payload ? JSON.parse(notification.payload) : {};
  const label = EVENT_LABELS[notification.event] || notification.event;
  const text = `【Bootes】${label}${payload.detail ? `：${payload.detail}` : ''}`;

  switch (notification.channel) {
    case 'log':
      console.info(`[notify] ${text}${notification.user_id ? ` (user ${notification.user_id})` : ''}`);
      return { ok: true };

    case 'telegram': {
      const token = process.env.TELEGRAM_BOT_TOKEN;
      const chatId = notification.recipient || process.env.TELEGRAM_CHAT_ID;
      if (!token || !chatId) return { ok: false, error: 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID 未配置' };
      const response = await fetch(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text }),
          signal: AbortSignal.timeout(8000)
        }
      );
      if (!response.ok) return { ok: false, error: `Telegram 返回 ${response.status}` };
      return { ok: true };
    }

    case 'email': {
      const webhook = process.env.NOTIFY_EMAIL_WEBHOOK;
      if (!webhook) return { ok: false, error: 'NOTIFY_EMAIL_WEBHOOK 未配置' };
      const response = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: notification.recipient,
          subject: `【Bootes】${label}`,
          text
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return { ok: false, error: `邮件 webhook 返回 ${response.status}` };
      return { ok: true };
    }

    default:
      return { ok: false, error: `未知通知渠道: ${notification.channel}` };
  }
}

// 处理待发送队列；单次限量，失败保留错误原因便于排查，不无限重试。
async function processNotifications(limit = 50) {
  const pending = commerce.listPendingNotifications(limit);
  const results = [];
  for (const item of pending) {
    try {
      const outcome = await deliver(item);
      commerce.updateNotification(item.id, outcome.ok ? 'sent' : 'failed', outcome.error || null);
      results.push({ id: item.id, ...outcome });
    } catch (error) {
      commerce.updateNotification(item.id, 'failed', error.message);
      results.push({ id: item.id, ok: false, error: error.message });
    }
  }
  return results;
}

module.exports = { deliver, processNotifications, EVENT_LABELS };
