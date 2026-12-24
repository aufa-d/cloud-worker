@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0\.."

if not exist ".env.cloud" (
  echo [ERROR] .env.cloud tidak ditemukan! Salin .env.cloud.example menjadi .env.cloud dulu.
  pause
  exit /b 1
)

echo [1/3] Sinkronisasi worker\wrangler.toml dari .env.cloud...
python scripts\sync_config.py || exit /b 1

echo [2/3] Mengunggah secrets Worker ke Cloudflare dari .env.cloud...
for /f "usebackq tokens=1,* delims==" %%A in (".env.cloud") do (
  set "K=%%A"
  set "V=%%B"
  if "!K!"=="S3_ACCESS_KEY_ID"       (<nul set /p="!V!") | npx --prefix worker wrangler secret put S3_ACCESS_KEY_ID --config worker\wrangler.toml
  if "!K!"=="S3_SECRET_ACCESS_KEY"   (<nul set /p="!V!") | npx --prefix worker wrangler secret put S3_SECRET_ACCESS_KEY --config worker\wrangler.toml
  if "!K!"=="TURNSTILE_SECRET_KEY"   (<nul set /p="!V!") | npx --prefix worker wrangler secret put TURNSTILE_SECRET_KEY --config worker\wrangler.toml
  if "!K!"=="GITHUB_DISPATCH_TOKEN"  (<nul set /p="!V!") | npx --prefix worker wrangler secret put GITHUB_DISPATCH_TOKEN --config worker\wrangler.toml
  if "!K!"=="ADMIN_BYPASS_TOKEN" (
    if not "!V!"=="" (<nul set /p="!V!") | npx --prefix worker wrangler secret put ADMIN_BYPASS_TOKEN --config worker\wrangler.toml
  )
)

echo [3/3] Deploying Cloudflare Worker (ggxview-api)...
cd worker
call npm install --no-audit --no-fund
call npx wrangler deploy
if errorlevel 1 (
  echo [ERROR] Deploy Worker gagal. Pastikan kamu sudah login via: npx wrangler login
  pause
  exit /b 1
)

echo.
echo [SUKSES] Cloudflare Worker GGXView berhasil di-deploy!
pause
