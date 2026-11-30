@echo off
title Tradingchart
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Start-Tradingchart.ps1"
if errorlevel 1 pause
