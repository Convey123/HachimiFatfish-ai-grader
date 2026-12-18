@echo off
chcp 65001 >nul
title 智学网 AI 阅卷 · 本地服务
cd /d "%~dp0"
set "NODE_EXE="
if defined ZX_NODE_EXE set "NODE_EXE=%ZX_NODE_EXE%"
if not defined NODE_EXE if exist "node\node.exe" set "NODE_EXE=node\node.exe"
if not defined NODE_EXE (
  for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
)
if not defined NODE_EXE (
  echo [错误] 找不到可用的 Node.js。
  echo 请使用包含 node 文件夹的官方发布压缩包，或先安装 Node.js 22 及以上版本。
  pause
  exit /b 1
)
echo.
echo  AI 阅卷本地服务（DeepSeek Harness 版）
echo  端口: 17891
echo  题目设置页: http://127.0.0.1:17891/config
echo  健康检查:   http://127.0.0.1:17891/health
echo.
echo  使用前请确认 DeepSeek Harness 已安装并登录 DeepSeek 账号，本窗口不要关闭。
echo ------------------------------------------------------------------
"%NODE_EXE%" zx_grade_server.mjs
echo.
echo 服务已退出。
pause
