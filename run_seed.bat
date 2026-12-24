@echo off
setlocal
cd /d "%~dp0"

if not exist ".env.cloud" (
  echo [ERROR] File .env.cloud belum ada!
  echo         Salin .env.cloud.example menjadi .env.cloud lalu isi kredensial kamu dulu.
  pause
  exit /b 1
)

echo [1/2] Sinkronisasi domain & config dari .env.cloud...
python scripts\sync_config.py || exit /b 1

echo [2/2] Menjalankan Initial Seeding ke S3 (aman diulang/resume jika putus)...
python scripts\seed_initial.py %*
if errorlevel 1 (
  echo [ERROR] Seeding berhenti dengan error. Jalankan ulang run_seed.bat untuk resume.
  pause
  exit /b 1
)

echo.
echo [SUKSES] Seeding selesai!
pause
