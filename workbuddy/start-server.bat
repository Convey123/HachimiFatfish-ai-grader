@echo off
chcp 65001 >nul
title AI 阅卷本地服务
cd /d "%~dp0"
set "NODE_EXE=node\node.exe"
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do if exist "%%~fD\node.exe" set "NODE_EXE=%%~fD\node.exe"
if not exist "%NODE_EXE%" (
  echo [错误] 找不到 node\node.exe，请确认压缩包已完整解压到当前文件夹
  pause
  exit /b 1
)
if /i "%NODE_EXE%"=="node\node.exe" (
  copy /y "node\node.exe" "%TEMP%\zx-grade-node.exe" >nul 2>nul
  if exist "%TEMP%\zx-grade-node.exe" set "NODE_EXE=%TEMP%\zx-grade-node.exe"
)
echo.
echo  AI 阅卷本地服务（WorkBuddy 积分版）
echo  端口: 17891
echo  题目设置页: http://127.0.0.1:17891/config
echo  健康检查:   http://127.0.0.1:17891/health
echo.
echo  使用前请保持 WorkBuddy 已登录并在运行，本窗口不要关闭。
echo ------------------------------------------------------------------
"%NODE_EXE%" zx_grade_server.mjs
echo.
echo 服务已退出。
pause
