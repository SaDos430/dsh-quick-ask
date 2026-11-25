@echo off
rem Run a script with the DSH Electron binary in node mode.
rem Required for reading app.asar and for loading the Electron-ABI koffi build.
setlocal
set ELECTRON_RUN_AS_NODE=1
"D:\DSH\DeepSeek Harness.exe" %*
