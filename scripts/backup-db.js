'use strict';

// SQLite 一致性备份：用 VACUUM INTO 在单事务内生成快照，包含 WAL 中未 checkpoint 的数据。
// 直接 cp *.db 会因 WAL 模式丢失最近事务，切勿用 cp 备份。
// 依赖 Node 22.5+ 内置 node:sqlite（与兑换系统运行时一致）。

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SRC = path.join(ROOT, 'apps', 'data');
const DEFAULT_DST = path.join(ROOT, 'backups');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--src' && argv[i + 1]) out.src = path.resolve(argv[++i]);
    if (argv[i] === '--dst' && argv[i + 1]) out.dst = path.resolve(argv[++i]);
    if (argv[i] === '--keep' && argv[i + 1]) out.keep = Number(argv[++i]);
  }
  return out;
}

function timestamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const srcDir = args.src || DEFAULT_SRC;
  const dstRoot = args.dst || DEFAULT_DST;
  const keep = Number.isFinite(args.keep) && args.keep > 0 ? args.keep : 7;

  if (!fs.existsSync(srcDir)) {
    console.error(`源目录不存在: ${srcDir}（docker 部署用 --src ./redeem-data）`);
    process.exit(1);
  }

  const dbs = fs.readdirSync(srcDir).filter(f => f.endsWith('.db') && !f.endsWith('-wal') && !f.endsWith('-shm'));
  if (!dbs.length) {
    console.error(`没有找到 .db 文件: ${srcDir}`);
    process.exit(1);
  }

  const stamp = timestamp();
  const batchDir = path.join(dstRoot, stamp);
  fs.mkdirSync(batchDir, { recursive: true });

  let ok = 0;
  for (const name of dbs) {
    const src = path.join(srcDir, name);
    const dst = path.join(batchDir, name);
    try {
      const db = new DatabaseSync(src, { readOnly: true });
      // 转义单引号，防止路径注入进 SQL 字符串字面量
      const sql = `VACUUM INTO '${dst.replace(/'/g, "''")}'`;
      db.exec(sql);
      db.close();
      const size = fs.statSync(dst).size;
      console.log(`  ✓ ${name} -> ${size} bytes`);
      ok++;
    } catch (error) {
      console.error(`  ✗ ${name}: ${error.message}`);
    }
  }

  // 轮转：只保留最近 keep 个批次目录
  const batches = fs.readdirSync(dstRoot)
    .filter(f => /^\d{8}-\d{6}$/.test(f))
    .sort()
    .reverse();
  for (const old of batches.slice(keep)) {
    fs.rmSync(path.join(dstRoot, old), { recursive: true, force: true });
    console.log(`  清理旧备份: ${old}`);
  }

  console.log(`备份完成: ${ok}/${dbs.length} 个库 -> ${batchDir}`);
  if (ok !== dbs.length) process.exitCode = 1;
}

main();
