@echo off
setlocal
cd /d "%~dp0\.."

if not exist ".env.cloud" (
  echo [ERROR] .env.cloud tidak ditemukan! Salin .env.cloud.example menjadi .env.cloud dulu.
  pause
  exit /b 1
)

where gh >nul 2>&1
if errorlevel 1 (
  echo [ERROR] GitHub CLI ^(gh^) belum terpasang. Install via: winget install GitHub.cli
  pause
  exit /b 1
)

python -c "import subprocess, sys; keys=['S3_ENDPOINT_URL','S3_ACCESS_KEY_ID','S3_SECRET_ACCESS_KEY','S3_REGION','S3_PUBLIC_BUCKET','S3_PRIVATE_BUCKET']; env={}; [env.__setitem__(l.split('=',1)[0].strip(), l.split('=',1)[1].strip().strip('\"').strip(\"'\")) for l in open('.env.cloud', encoding='utf-8', errors='ignore') if l.strip() and not l.strip().startswith('#') and '=' in l]; repo=env.get('GITHUB_REPO','').strip(); (print('[ERROR] GITHUB_REPO kosong di .env.cloud') or sys.exit(1)) if not repo else print(f'Mengatur GitHub Actions Secrets untuk {repo}...'); [sys.exit(1) for k in keys if env.get(k) and (print(f'  Setting {k}...') or subprocess.run(['gh','secret','set',k,'--repo',repo], input=env[k].encode('utf-8')).returncode != 0)]"
if errorlevel 1 (
  echo [ERROR] Gagal menyinkronkan salah satu GitHub Actions Secret.
  pause
  exit /b 1
)

echo.
echo [SUKSES] Semua GitHub Actions Secrets berhasil disinkronkan!
pause
