@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PATH=%PATH:"=%"

where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js не найден. Установите Node.js 20+ с https://nodejs.org/
  pause
  exit /b 1
)

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo [!] FFmpeg не найден в PATH.
  pause
  exit /b 1
)

echo Подготовка быстрых видео-прокси...
node tools/prepare-media.mjs
if errorlevel 1 pause & exit /b 1

echo Запуск TN Studio с доступом по Wi-Fi (для Android/телефона)...
node server.mjs --lan --open
pause
