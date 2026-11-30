@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在初始化 wpc PostgreSQL 并同步本地数据...
call npm.cmd run db:init-wpc
pause
