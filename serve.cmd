@echo off
chcp 65001 >nul 2>nul
title PureYTB Control Server
node --no-warnings "%~dp0server.js" %*
