@echo off
title Assistente Idle Eco (1 Processo · 4 Contas Headless + /hunt)
cd /d "%~dp0"
echo Iniciando Assistente Idle Eco em 1 unico processo Node (sem Electron/Chromium)...
echo.
node src/headless/multi-daemon.mjs
if errorlevel 1 (
  echo.
  echo Falha ao iniciar Assistente Idle Eco. Verifique se Node.js esta instalado.
  pause
)
