FROM node:18-alpine

# ping 命令依赖 iputils
RUN apk add --no-cache iputils

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY . .

EXPOSE 3000

# 数据持久化目录（data.json 存放位置）
VOLUME ["/app"]

CMD ["node", "server.js"]
