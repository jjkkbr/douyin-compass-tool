@echo off
setlocal
start "" powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0scripts\run-luopan-services.ps1"
echo 罗盘选品服务守护进程已启动；后端和 frpc 会在退出后自动重启。
echo 可选开机自启命令（当前 Windows 用户登录时启动）：
echo schtasks /Create /TN LuopanCompass /SC ONLOGON /TR "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\Users\demo\.gemini\antigravity\scratch\douyin-compass-tool\scripts\run-luopan-services.ps1" /F
endlocal
