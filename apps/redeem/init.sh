# 初始化脚本

#!/bin/bash

set -e

echo "🚀 开始初始化兑换系统..."

# 创建数据目录
mkdir -p data

# 复制环境配置文件
if [ ! -f .env ]; then
  echo "📝 创建环境配置文件..."
  cp .env.example .env
  echo "⚠️  请编辑 .env 文件，设置 SESSION_SECRET 等配置"
fi

# 创建数据库目录
mkdir -p backend/data

echo "📦 安装 Node.js 依赖..."
cd backend && npm install

echo "✅ 初始化完成！"
echo ""
echo "启动命令："
echo "  cd backend && npm start"
echo ""
echo "开发模式："
echo "  cd backend && npm run dev"
echo ""
echo "访问地址：http://localhost:3000"