<#
  CMAT Agent Local Demo Launcher
  Starts the FastAPI parser/LLM backend on http://127.0.0.1:8000
  and the Next.js frontend (UI + agent routes + /api proxy) on http://127.0.0.1:3000
#>

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"
$ParserDir = Join-Path $RepoRoot "parser_server"

if (-not (Test-Path $VenvPython)) {
    Write-Error "Python virtualenv not found at $VenvPython. Create it first with: python -m venv .venv"
    exit 1
}

Write-Host "Starting CMAT Parser Backend on http://127.0.0.1:8000 ..." -ForegroundColor Cyan
$backendProc = Start-Process -FilePath $VenvPython `
    -ArgumentList "-m", "uvicorn", "parse_file:app", "--host", "127.0.0.1", "--port", "8000" `
    -WorkingDirectory $ParserDir `
    -PassThru

try {
    $env:CMAT_API_BASE_URL = "http://127.0.0.1:8000"
    Write-Host "Starting CMAT Frontend on http://127.0.0.1:3000 ..." -ForegroundColor Green
    Set-Location $RepoRoot
    npm.cmd run dev -- --hostname 127.0.0.1 --port 3000
}
finally {
    if ($backendProc -and -not $backendProc.HasExited) {
        Write-Host "Stopping CMAT Parser Backend (PID $($backendProc.Id))..." -ForegroundColor Yellow
        Stop-Process -Id $backendProc.Id -Force -ErrorAction SilentlyContinue
    }
}
