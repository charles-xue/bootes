'use strict';

// nginx 路由契约测试：直接解析仓库根的 nginx.conf，按 nginx 的 location
// 匹配优先级模拟请求分发，断言关键路径落到正确上游。
// 目的：锁住"前端 /api/* 必须进 redeem、/v1 必须进 one-api、网关走 /relay/v1"
// 这条集成契约——单测直连 3000 端口覆盖不到这一层。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const NGINX_CONF = path.resolve(__dirname, '../../../../nginx.conf');
const conf = fs.readFileSync(NGINX_CONF, 'utf8');

// 解析所有 location 块，提取 modifier / pattern / proxy_pass
function parseLocations(text) {
  const rules = [];
  const lines = text.split('\n');
  let current = null;
  let depth = 0;
  for (const line of lines) {
    const locMatch = line.match(/^\s*location\s+(=\s+|\^~\s+|~\s+)?(\S+)\s*\{/);
    if (locMatch && !current) {
      current = {
        modifier: (locMatch[1] || '').trim(),
        pattern: locMatch[2],
        proxy: null
      };
      depth = 1 + ((line.match(/\{/g) || []).length - 1);
      continue;
    }
    if (current) {
      const pp = line.match(/proxy_pass\s+(\S+);/);
      if (pp && !current.proxy) current.proxy = pp[1];
      depth += (line.match(/\{/g) || []).length;
      depth -= (line.match(/\}/g) || []).length;
      if (depth <= 0) {
        rules.push(current);
        current = null;
      }
    }
  }
  return rules;
}

const rules = parseLocations(conf);

function matchLocation(requestPath) {
  // 1. 精确匹配
  const exact = rules.find(r => r.modifier === '=' && r.pattern === requestPath);
  if (exact) return exact;

  // 2. 普通/非正则前缀，取最长
  const prefixes = rules
    .filter(r => (r.modifier === '' || r.modifier === '^~') && requestPath.startsWith(r.pattern))
    .sort((a, b) => b.pattern.length - a.pattern.length);
  const longest = prefixes[0];
  if (longest && longest.modifier === '^~') return longest;

  // 3. 正则匹配，按配置顺序第一个命中
  for (const r of rules.filter(x => x.modifier === '~')) {
    if (new RegExp(r.pattern).test(requestPath)) return r;
  }

  // 4. 最长普通前缀
  return longest || null;
}

function upstreamOf(rule) {
  if (!rule || !rule.proxy) return null;
  const m = rule.proxy.match(/^http:\/\/([^/]+)/);
  return m ? m[1] : null;
}

const CASES = [
  // 兑换系统 API —— 前端绝对路径 /api/<模块>，必须进 redeem
  ['/api/commerce/overview', 'redeem'],
  ['/api/commerce-admin/plans', 'redeem'],
  ['/api/auth/login', 'redeem'],
  ['/api/redeem/submit', 'redeem'],
  ['/api/payment/notify', 'redeem'],
  ['/api/relay-admin/accounts', 'redeem'],
  ['/api/workspaces', 'redeem'],
  ['/api/reminders', 'redeem'],
  ['/api/admin/channels', 'redeem'],
  ['/api/relay-user/overview', 'redeem'],
  ['/api/ops/summary', 'redeem'],
  ['/api/admin/batch-redeem/preview', 'redeem'],
  ['/api/admin/channel-selector/pick', 'redeem'],
  ['/api/admin/stats-trend/overview', 'redeem'],
  ['/api/workspaces/1/report.csv', 'redeem'],
  // one-api 管理接口 —— 不在 redeem 白名单，落回 one-api
  ['/api/token/', 'one-api'],
  ['/api/user/self', 'one-api'],
  // LLM 调用入口归 one-api，保住兑换后发 key 的主流程
  ['/v1/chat/completions', 'one-api'],
  ['/v1/models', 'one-api'],
  // 自研反代网关走独立前缀，nginx 改写为 redeem 的 /v1/*
  ['/relay/v1/models', 'redeem'],
  ['/relay/v1/chat/completions', 'redeem'],
  // OAuth 回调
  ['/oauth/callback', 'redeem'],
  // 前端页面 / 静态资源
  ['/redeem/account.html', 'redeem'],
  ['/redeem/shoelace-enhance.js', 'redeem'],
  ['/redeem/legal.html', 'redeem'],
  // 健康检查与发卡站
  ['/health', 'redeem'],
  ['/', 'shop'],
  ['/admin/', 'shop']
];

test('nginx.conf 解析出全部 location 且都有 proxy_pass', () => {
  assert.ok(rules.length >= 9, `location 数量异常: ${rules.length}`);
  for (const r of rules) {
    assert.ok(r.proxy, `location ${r.modifier} ${r.pattern} 缺少 proxy_pass`);
  }
});

for (const [requestPath, expected] of CASES) {
  test(`路由 ${requestPath} -> ${expected}`, () => {
    const rule = matchLocation(requestPath);
    assert.ok(rule, `没有 location 匹配 ${requestPath}`);
    assert.equal(upstreamOf(rule), expected,
      `${requestPath} 落到了 ${upstreamOf(rule)}，期望 ${expected}` +
      `（命中规则: ${rule.modifier} ${rule.pattern} -> ${rule.proxy}）`);
  });
}

test('网关前缀 proxy_pass 正确改写 /relay/v1 为 /v1', () => {
  const rule = matchLocation('/relay/v1/chat/completions');
  assert.equal(rule.proxy, 'http://redeem/v1/');
});

test('流式 LLM 路由关闭了缓冲', () => {
  for (const p of ['/v1/chat/completions', '/relay/v1/chat/completions']) {
    const block = conf.slice(conf.indexOf(`location ${p === '/v1/chat/completions' ? '^~ /v1/' : '^~ /relay/v1/'}`));
    const segment = block.slice(0, block.indexOf('}'));
    assert.match(segment, /proxy_buffering\s+off/, `${p} 未关闭 proxy_buffering`);
  }
});
