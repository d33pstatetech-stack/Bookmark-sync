# MarkBridge launcher for Windows (PowerShell).
#
# Run it directly:   powershell -ExecutionPolicy Bypass -File deploy\start-markbridge.ps1
# For autostart, point Task Scheduler at this script — see deploy\README.md.
#
# Edit the variables marked EDIT, then leave the rest alone.

$ErrorActionPreference = 'Stop'

# --- EDIT: configuration -----------------------------------------------------
# Bind address. 127.0.0.1 = this PC only (safest default).
# For LAN/Tailscale access use 0.0.0.0 (all interfaces) or this PC's
# LAN/Tailscale IP, AND list every hostname/IP clients will use in
# MARKBRIDGE_ALLOWED_HOSTS below — both must be set; see deploy\README.md.
$env:HOST = '127.0.0.1'
# Port. Default 3847.
$env:PORT = '3847'
# EDIT: comma-separated hostnames/IPs clients connect with, e.g.
#   $env:MARKBRIDGE_ALLOWED_HOSTS = 'mypc.tail1234.ts.net,192.168.1.50'
# Loopback (localhost, 127.0.0.1, ::1) is always allowed. Leave empty for
# loopback-only.
$env:MARKBRIDGE_ALLOWED_HOSTS = ''
# EDIT (optional): where the database + token live. Empty = <repo>\data.
# $env:MARKBRIDGE_DATA_DIR = 'C:\MarkBridge\data'
# Optional: pin the bearer token instead of the generated data\token file.
# Prefer the generated file; if you set this, anyone who can read this
# script can read the token.
# $env:MARKBRIDGE_TOKEN = 'EDIT-replace-with-a-long-random-token'
# Optional: seed sample profiles on first run only. Remove after first start.
# $env:MARKBRIDGE_SEED = '1'

# --- Launch ------------------------------------------------------------------
# Repo root is the parent of this script's folder (deploy\).
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Error 'Node.js was not found on PATH. Install Node >= 22.5 from https://nodejs.org and re-run.'
    exit 1
}

$nodeVersion = (& node --version).Trim()          # e.g. v22.14.0
$parts = $nodeVersion.TrimStart('v').Split('.')
if ([int]$parts[0] -lt 22 -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -lt 5)) {
    Write-Error "MarkBridge needs Node >= 22.5; found $nodeVersion. Upgrade Node and re-run."
    exit 1
}

Write-Host "Starting MarkBridge ($nodeVersion) from $RepoRoot on $($env:HOST):$($env:PORT) ..."
& node server.js
exit $LASTEXITCODE
