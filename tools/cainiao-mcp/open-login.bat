@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在打开菜鸟驿站 / 淘宝个人账号登录窗口（扫码后自动保存本地登录态）...
node dist\cli\open-login-browser.js cainiao
pause
