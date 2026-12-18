FROM node:20-alpine

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public

ENV HOST=0.0.0.0
ENV PORT=8080
ENV PUBLIC_MODE=1
ENV DEFAULT_SOURCE_URL=https://api.wujinapi.net/api.php/provide/vod
ENV DEFAULT_SOURCE_NAME=无尽资源

RUN mkdir -p /app/data

EXPOSE 8080

CMD ["node", "server.js"]
