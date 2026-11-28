@echo off
setlocal
set "DIR=%~dp0"
node "%DIR%codex-purge.mjs" %*
