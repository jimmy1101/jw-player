#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/var/www/jw-player"
SRC_TAR="/tmp/jw-player.tar.gz"
APP_USER="${DEPLOY_USER:-ubuntu}"
APP_PORT="${APP_PORT:-8082}"
HTTPS_PORT="${HTTPS_PORT:-9443}"
DEPLOY_DOMAIN="${DEPLOY_DOMAIN:-}"
SSL_CERT_NAME="${SSL_CERT_NAME:-}"

if [ ! -f "${SRC_TAR}" ]; then
  echo "ERROR: ${SRC_TAR} not found"
  exit 1
fi

echo ">> [1/5] 解压项目到 ${APP_DIR}..."
mkdir -p "${APP_DIR}" "${APP_DIR}/data"
tar -xzf "${SRC_TAR}" -C "${APP_DIR}"
rm -f "${SRC_TAR}"

SSL_CERT_PATH=""
SSL_KEY_PATH=""
if [ -n "${DEPLOY_DOMAIN}" ] && [ -d "${APP_DIR}/deploy/certs" ]; then
  CERT_SRC=$(find "${APP_DIR}/deploy/certs" -maxdepth 1 -type f \( -iname "*.pem" -o -iname "*.crt" \) ! -iname "*key*" | head -n 1 || true)
  KEY_SRC=$(find "${APP_DIR}/deploy/certs" -maxdepth 1 -type f \( -iname "*.key" -o -iname "*key*.pem" \) | head -n 1 || true)
  if [ -n "${CERT_SRC}" ] && [ -n "${KEY_SRC}" ]; then
    SSL_DIR="/etc/nginx/ssl/${DEPLOY_DOMAIN}"
    mkdir -p "${SSL_DIR}"
    mv "${CERT_SRC}" "${SSL_DIR}/fullchain.pem"
    mv "${KEY_SRC}" "${SSL_DIR}/privkey.key"
    chmod 644 "${SSL_DIR}/fullchain.pem"
    chmod 600 "${SSL_DIR}/privkey.key"
    SSL_CERT_PATH="${SSL_DIR}/fullchain.pem"
    SSL_KEY_PATH="${SSL_DIR}/privkey.key"
    echo "   已安装自定义 SSL 证书到 ${SSL_DIR}/"
  fi
  rm -rf "${APP_DIR}/deploy/certs"
fi

if [ -z "${SSL_CERT_PATH}" ] && [ -n "${DEPLOY_DOMAIN}" ]; then
  if [ -f "/etc/nginx/ssl/${DEPLOY_DOMAIN}/fullchain.pem" ] && [ -f "/etc/nginx/ssl/${DEPLOY_DOMAIN}/privkey.key" ]; then
    SSL_CERT_PATH="/etc/nginx/ssl/${DEPLOY_DOMAIN}/fullchain.pem"
    SSL_KEY_PATH="/etc/nginx/ssl/${DEPLOY_DOMAIN}/privkey.key"
  elif [ -n "${SSL_CERT_NAME}" ] && [ -f "/etc/letsencrypt/live/${SSL_CERT_NAME}/fullchain.pem" ]; then
    SSL_CERT_PATH="/etc/letsencrypt/live/${SSL_CERT_NAME}/fullchain.pem"
    SSL_KEY_PATH="/etc/letsencrypt/live/${SSL_CERT_NAME}/privkey.pem"
  fi
fi

chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"

echo ">> [2/5] 检查端口占用..."
ss -tlpn | grep -E ":${APP_PORT}\b|:${HTTPS_PORT}\b" || true

echo ">> [3/5] 使用 PM2 启动 jw-player (127.0.0.1:${APP_PORT})..."
cd "${APP_DIR}"
pm2 delete jw-player 2>/dev/null || true
PORT="${APP_PORT}" pm2 start deploy/ecosystem.config.js --update-env
pm2 save

echo ">> [4/5] 更新 Nginx 反代配置..."
if [ -n "${DEPLOY_DOMAIN}" ] && [ -n "${SSL_CERT_PATH}" ] && [ -n "${SSL_KEY_PATH}" ]; then
  cat > /etc/nginx/sites-available/jw-player <<EOF
server {
    listen ${HTTPS_PORT} ssl;
    server_name ${DEPLOY_DOMAIN};

    ssl_certificate ${SSL_CERT_PATH};
    ssl_certificate_key ${SSL_KEY_PATH};

    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_read_timeout 120s;
    }
}
EOF
else
  cp deploy/nginx-tv.conf /etc/nginx/sites-available/jw-player
fi

ln -sf /etc/nginx/sites-available/jw-player /etc/nginx/sites-enabled/
nginx -t
systemctl reload nginx

echo ">> [5/5] 部署完成! PM2 进程状态:"
pm2 list
if [ -n "${DEPLOY_DOMAIN}" ]; then
  if [ "${HTTPS_PORT}" = "443" ]; then
    echo ">> 访问地址: https://${DEPLOY_DOMAIN}/"
  else
    echo ">> 访问地址: https://${DEPLOY_DOMAIN}:${HTTPS_PORT}/"
  fi
fi
