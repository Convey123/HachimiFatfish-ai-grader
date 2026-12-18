@echo off
chcp 65001 >nul
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":17891" ^| findstr "LISTENING"') do (
  echo 正在停止进程 PID %%a
  taskkill /f /pid %%a
)
echo 已停止（如果本来没在运行则忽略）。
pause
