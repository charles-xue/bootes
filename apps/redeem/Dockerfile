FROM node:22-alpine

WORKDIR /app

# 安装依赖
COPY backend/package*.json ./
RUN npm install --production

# 复制后端代码
COPY backend/ ./

# 复制前端页面
COPY frontend/ ./frontend/

# 创建数据目录
RUN mkdir -p data

# 暴露端口
EXPOSE 3000

# 启动命令
CMD ["node", "server.js"]