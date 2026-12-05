@echo off
rem dsh-quick-ask dev harness: run the companion against a fake host.
rem No install into DSH, no profile changes. The answer text is canned.
rem
rem - Select text in any app (drag, or double-click a word).
rem - A toolbar appears; click "Send to Agent" (the only button).
rem - A floating window streams a fixed test answer.
rem - Close with Ctrl+C in this window.
rem
rem Tip: set DSH_QA_SELFTEST=1 below to skip selecting and just pop the windows.
rem
rem The DSH install dir is taken from DSH_APP_DIR; it defaults to D:\DSH.
rem   set DSH_APP_DIR=E:\Apps\DSH

setlocal
if not defined DSH_APP_DIR set "DSH_APP_DIR=D:\DSH"
set ELECTRON_RUN_AS_NODE=1
rem koffi lives inside the DSH app.asar; the companion walks up from this path.
set DSH_QA_HOST_ENTRY=%DSH_APP_DIR%\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js
rem set DSH_QA_SELFTEST=1

cd /d "%~dp0.."
echo === dsh-quick-ask dev harness ===
echo Select text anywhere in Windows to show the toolbar.
echo Press Ctrl+C to stop.
echo.
"%DSH_APP_DIR%\DeepSeek Harness.exe" "companion\devhost.mjs"
