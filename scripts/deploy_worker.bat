@echo off
setlocal
cd /d "%~dp0\.."

if not exist ".env.cloud" (
  echo [ERROR] .env.cloud tidak ditemukan! Salin .env.cloud.example menjadi .env.cloud dulu.
  pause
  exit /b 1
)

echo [1/3] Sinkronisasi worker\wrangler.toml dari .env.cloud...
python scripts\sync_config.py || (pause & exit /b 1)

cd /d "%~dp0\..\worker"

echo [2/3] Install dependensi & deploy Cloudflare Worker (ggxview-api)...
call npm install --no-audit --no-fund
call npx wrangler deploy
if errorlevel 1 (
  echo [ERROR] Deploy Worker gagal. Pastikan kamu sudah login via: npx wrangler login
  pause
  exit /b 1
)

echo [3/3] Mengunggah secrets Worker ke Cloudflare dari .env.cloud...
python -c "import subprocess, sys; keys=['S3_ACCESS_KEY_ID','S3_SECRET_ACCESS_KEY','TURNSTILE_SECRET_KEY','GITHUB_DISPATCH_TOKEN','ADMIN_BYPASS_TOKEN']; env={}; [env.__setitem__(l.split('=',1)[0].strip(), l.split('=',1)[1].strip().strip('\"').strip(\"'\")) for l in open('..\\.env.cloud', encoding='utf-8', errors='ignore') if l.strip() and not l.strip().startswith('#') and '=' in l]; [sys.exit(1) for k in keys if env.get(k) and subprocess.run(['npx','wrangler','secret','put',k], input=env[k].encode('utf-8'), shell=True).returncode != 0]"
if errorlevel 1 (
  echo [ERROR] Gagal mengunggah salah satu secret Worker.
  pause
  exit /b 1
)

echo.
echo [SUKSES] Cloudflare Worker GGXView dan seluruh secrets berhasil di-deploy!
pause