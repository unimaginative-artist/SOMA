@echo off
REM SOMA Quant Sentinel Single Execution Runner (for Windows Task Scheduler)
cd /d "%~dp0\.."
"C:\Program Files\nodejs\node.exe" scripts\start_quant_sentinel.mjs --once
