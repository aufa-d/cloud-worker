@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0\.."

if not exist ".env.cloud" (
  echo [ERROR] .env.cloud tidak ditemukan!
  pause
  exit /b 1
)

where gh >nul 2>&1
if errorlevel 1 (
  echo [ERROR] GitHub CLI ^(gh^) belum terpasang. Install via: winget install GitHub.cli
  pause
  exit /b 1
)

set "REPO="
for /f "usebackq tokens=1,* delims==" %%A in (".env.cloud") do (
  if "%%A"=="GITHUB_REPO" set "REPO=%%B"
)
if "!REPO!"=="" (
  echo [ERROR] GITHUB_REPO kosong di .env.cloud
  pause
  exit /b 1
)

echo Mengatur GitHub Actions Secrets untuk !REPO!...
for /f "usebackq tokens=1,* delims==" %%A in (".env.cloud") do (
  set "K=%%A"
  set "V=%%B"
  for %%S in (S3_ENDPOINT_URL S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY S3_REGION S3_PUBLIC_BUCKET S3_PRIVATE_BUCKET) do (
    if "!K!"=="%%S" (
      echo   Setting %%S...
      gh secret set %%S --repo "!REPO!" --body "!V!"
    )
  )
)

echo.
echo [SUKSES] Semua GitHub Actions Secrets berhasil disinkronkan!
pause
