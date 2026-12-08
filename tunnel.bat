@echo off
chcp 65001 >nul
title Cloudflare Tunnel
:loop
echo [%time%] Запуск туннеля...
npx cloudflared tunnel --url http://localhost:3000 --protocol http2 --edge-ip-version 4 > tunnel.log 2>&1
echo [%time%] Туннель упал, перезапуск через 5 секунд...
timeout /t 5 /nobreak >nul
goto loop