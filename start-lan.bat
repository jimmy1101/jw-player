@echo off
chcp 65001 >nul
cd /d "%~dp0"
set PORT=8080
set HOST=0.0.0.0
echo 正在启动局域网共享模式 (本机 http://localhost:8080 ，手机/电视请访问本机局域网IP:8080)...
start "" "http://localhost:8080"
node server.js
pause
