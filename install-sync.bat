@echo off
rem Register the local Native Messaging sync host so Firefox and Chromium
rem browsers (Chrome, Edge, Brave, Vivaldi) share your Southpaw Sessions
rem library automatically through one local file — no background server.
rem
rem Uses user-level HKCU registry keys (no administrator rights needed).
rem Pass --uninstall to remove it.
setlocal
cd /d "%~dp0"
node native\install.mjs %*
echo.
pause
