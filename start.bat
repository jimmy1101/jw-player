@echo off
chcp 65001 >nul
cd /d "%~dp0"
set PORT=8080
set HOST=127.0.0.1
echo 正在启动本地全能源播放器 (http://127.0.0.1:8080)...
start "" "http://127.0.0.1:8080"
node server.js
pause
