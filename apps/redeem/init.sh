#!/usr/bin/env bash
# 兑换系统本地初始化脚本
set -e

# 脚本位于 apps/redeem/；数据实际落在 apps/data/（见 db.js 与 credential-store.js 的 ../../data）
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REDEEM_DIR="$HERE"
APP_DATA_DIR="$(cd "$HERE/.." && pwd)/data"

echo "🚀 开始初始化兑换系统..."

mkdir -p "$APP_DATA_DIR"

# 复制环境配置文件（模板位于 apps/redeem/.env.example）
if [ ! -f "$REDEEM_DIR/.env" ]; then
  echo "📝 创建环境配置文件 $REDEEM_DIR/.env ..."
  cp "$REDEEM_DIR/.env.example" "$REDEEM_DIR/.env"
  echo "⚠️  请编辑 .env，至少设置 SESSION_SECRET（ openssl rand -hex 32 ）"
fi

echo "📦 安装 Node.js 依赖..."
(cd "$REDEEM_DIR/backend" && npm install)

echo "✅ 初始化完成！"
echo ""
echo "启动："
echo "  cd \"$REDEEM_DIR/backend\" && SESSION_SECRET=\$(openssl rand -hex 32) npm start"
echo "访问：http://localhost:3000"
echo ""
echo "说明：运行时数据库在 $APP_DATA_DIR/（已被 git 忽略）"
