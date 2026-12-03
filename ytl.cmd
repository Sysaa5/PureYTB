@echo off
chcp 65001 >nul 2>nul
node --no-warnings "%~dp0ctrl.js" %*
