@echo off
REM Launch WebDrop. Point a Task Scheduler "At log on" task at this file
REM (or drop a shortcut to it in shell:startup) to keep it running.
cd /d "%~dp0"
node server.js
