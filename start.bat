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
  echo [!] FFmpeg не найден в PATH. Установите FFmpeg для экспорта видео.
  pause
  exit /b 1
)

node -e "fetch('http://127.0.0.1:4210/api/info').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >nul 2>nul
if not errorlevel 1 (
  start "" "http://127.0.0.1:4210/"
  exit /b 0
)

echo Подготовка быстрых видео-прокси (один раз при первом запуске)...
node tools/prepare-media.mjs
if errorlevel 1 (
  echo [!] Ошибка подготовки медиа.
  pause
  exit /b 1
)

echo Запуск TN Studio... Не закрывайте это окно, пока работаете в редакторе.
node server.mjs --open
pause
