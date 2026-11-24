@echo off
rem Thin shim: same verbs as webpi.sh, logic lives in webpi.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0webpi.ps1" %*
