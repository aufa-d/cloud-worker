@echo off
setlocal
cd /d "%~dp0\.."

if not exist ".env.cloud" (
  echo [ERROR] .env.cloud tidak ditemukan! Salin .env.cloud.example menjadi .env.cloud dulu.
  pause
  exit /b 1
)

echo [1/2] Sinkronisasi web\config.js dari .env.cloud...
python scripts\sync_config.py || exit /b 1

echo [2/2] Deploying static folder web\ ke Cloudflare Pages (project: ggxview)...
call npx wrangler pages deploy web --project-name=ggxview
if errorlevel 1 (
  echo [ERROR] Deploy Pages gagal. Pastikan kamu sudah login via: npx wrangler login
  pause
  exit /b 1
)

echo.
echo [SUKSES] Static viewer web\ berhasil live di Cloudflare Pages!
pause
