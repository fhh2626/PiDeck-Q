@echo off
setlocal
rem Exercise the real launcher without waiting for the Qt SDK and full build.
set "VSROOT="
set "PATH=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer;%PATH%"
for /f "usebackq tokens=*" %%i in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSROOT=%%i"
if not defined VSROOT exit /b 1
call "%VSROOT%\Common7\Tools\VsDevCmd.bat" -no_logo -arch=x64 -host_arch=x64
if errorlevel 1 exit /b 1
set "OUT=build\windows\desktop-check"
if not exist "%OUT%" mkdir "%OUT%"
cl.exe /nologo /EHsc /std:c++20 /utf-8 /MT /Fo:%OUT%\launcher.obj /Fe:%OUT%\launcher.exe native\tests\IsolatedDesktopLauncher.cpp user32.lib advapi32.lib
if errorlevel 1 exit /b 1
%OUT%\launcher.exe --self-test
if not "%errorlevel%"=="0" exit /b 1
%OUT%\launcher.exe --standard-user --self-test
if not "%errorlevel%"=="0" exit /b 1
