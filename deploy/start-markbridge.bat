@echo off
rem MarkBridge launcher for Windows (cmd.exe / double-click / Task Scheduler).
rem For autostart, point Task Scheduler at this script - see deploy\README.md.
rem
rem Edit the variables marked EDIT, then leave the rest alone.

setlocal

rem --- EDIT: configuration ---------------------------------------------------
rem Bind address. 127.0.0.1 = this PC only (safest default).
rem For LAN/Tailscale access use 0.0.0.0 (all interfaces) or this PC's
rem LAN/Tailscale IP, AND list every hostname/IP clients will use in
rem MARKBRIDGE_ALLOWED_HOSTS below - both must be set; see deploy\README.md.
set "HOST=127.0.0.1"
rem Port. Default 3847.
set "PORT=3847"
rem EDIT: comma-separated hostnames/IPs clients connect with, e.g.
rem   set "MARKBRIDGE_ALLOWED_HOSTS=mypc.tail1234.ts.net,192.168.1.50"
rem Loopback (localhost, 127.0.0.1, ::1) is always allowed. Leave empty for
rem loopback-only.
set "MARKBRIDGE_ALLOWED_HOSTS="
rem EDIT (optional): where the database + token live. Empty = <repo>\data.
rem set "MARKBRIDGE_DATA_DIR=C:\MarkBridge\data"
rem Optional: pin the bearer token instead of the generated data\token file.
rem Prefer the generated file; if you set this, anyone who can read this
rem script can read the token.
rem set "MARKBRIDGE_TOKEN=EDIT-replace-with-a-long-random-token"
rem Optional: seed sample profiles on first run only. Remove after first start.
rem set "MARKBRIDGE_SEED=1"

rem --- Launch ----------------------------------------------------------------
rem Repo root is the parent of this script's folder (deploy\).
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
    echo ERROR: Node.js was not found on PATH.
    echo Install Node ^>= 22.5 from https://nodejs.org and re-run.
    exit /b 1
)

for /f "delims=" %%v in ('node --version') do set "NODE_VERSION=%%v"
echo Starting MarkBridge (%NODE_VERSION%) from %CD% on %HOST%:%PORT% ...
echo (MarkBridge needs Node ^>= 22.5 - check the version above if it fails to start.)

node server.js
exit /b %ERRORLEVEL%
