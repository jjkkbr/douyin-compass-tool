@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动【抖音电商罗盘·团队选品采集与登记平台】...
echo 启动后请在浏览器打开: http://127.0.0.1:3100
start "" "http://127.0.0.1:3100"
npm.cmd run start
pause
