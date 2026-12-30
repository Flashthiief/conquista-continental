@echo off
chcp 65001 >nul
title Conquista Continental
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js nao encontrado. Instale o Node 24 em https://nodejs.org e rode este arquivo de novo.
  pause
  exit /b 1
)
node -v
if not exist node_modules (
  echo Instalando dependencias, primeira vez demora alguns minutos...
  call npx --yes npm@12.1.0 ci --ignore-scripts
  if errorlevel 1 ( echo Falha na instalacao. & pause & exit /b 1 )
)
echo Subindo o jogo... o navegador abre em http://localhost:9000
start "" http://localhost:9000
call npx --yes npm@12.1.0 run dev
pause
