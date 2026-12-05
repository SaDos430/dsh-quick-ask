@echo off
rem Run a script with the DSH Electron binary in node mode.
rem Required for reading app.asar and for loading the Electron-ABI koffi build.
rem
rem The DSH install dir is taken from DSH_APP_DIR; it defaults to D:\DSH.
rem (DSH_HOME is NOT used here - DSH itself owns that name for its config dir.)
rem   set DSH_APP_DIR=E:\Apps\DSH
setlocal
if not defined DSH_APP_DIR set "DSH_APP_DIR=D:\DSH"
set ELECTRON_RUN_AS_NODE=1
"%DSH_APP_DIR%\DeepSeek Harness.exe" %*
