@echo off
setlocal
cd /d "%~dp0"
if not defined VSCMD_VER call "%ProgramFiles(x86)%\Microsoft Visual Studio\18\BuildTools\Common7\Tools\VsDevCmd.bat" -arch=x64 -host_arch=x64 -no_logo
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /O2 /MT /LD /guard:cf /W4 /wd4191 engine.cc /link /OUT:engine.node /DYNAMICBASE /NXCOMPAT /guard:cf /CETCOMPAT psapi.lib
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++17 /EHsc /O2 /MT /guard:cf /W4 cli.cc /link /OUT:NeonCompressCLI.exe /DYNAMICBASE /NXCOMPAT /guard:cf /CETCOMPAT shell32.lib
if errorlevel 1 exit /b 1
node -e "require('node:assert/strict').equal(require('./engine.node')(0,process.pid,0), 0)"
