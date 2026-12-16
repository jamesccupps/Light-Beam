@echo off
rem Builds Beam's sign-in helper (Beam 1.57) with the C# compiler that ships with .NET Framework 4.8, like the work agent:
rem its own src\SignIn.cs plus the work agent's screen code (Screen.cs, Rfb.cs and what they use), built with SIGNIN.
rem Output: signin\bin\BeamSignIn.exe, copied to dist\BeamSignIn.exe, plus dist\BeamSignIn.exe.json (version, SHA-256,
rem size, signature over "beam-signin-update\n...": windows\update-key.mjs ... signin). The helpers on the PCs install
rem only a build signed with the key whose public half is in them. The version lives in src\SignIn.cs (Version.Text).
setlocal
set "HERE=%~dp0"
set "WIN=%HERE%..\windows"
set "AGENT=%HERE%..\work-agent\src"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo .NET Framework 4.x C# compiler not found.
  exit /b 1
)
set "VER="
for /f tokens^=2^ delims^=^" %%a in ('findstr /c:"public const string Text" "%HERE%src\SignIn.cs"') do set "VER=%%a"
if not defined VER (
  echo Could not read the version from src\SignIn.cs
  exit /b 1
)
set "NODE="
for /f "delims=" %%n in ('where node 2^>nul') do if not defined NODE set "NODE=%%n"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo Node.js is needed to sign the build ^(update-key.mjs^).
  exit /b 1
)
if not exist "%HERE%obj" mkdir "%HERE%obj"
if not exist "%HERE%bin" mkdir "%HERE%bin"
"%NODE%" "%WIN%\update-key.mjs" public-cs "%HERE%obj\UpdateKey.cs"
if errorlevel 1 (
  echo Could not prepare the update-signing key.
  exit /b 1
)
"%CSC%" /nologo /target:exe /platform:anycpu /optimize+ /warn:4 /langversion:5 /codepage:65001 /define:SIGNIN ^
  /out:"%HERE%bin\BeamSignIn.exe" ^
  /r:System.dll /r:System.Core.dll /r:System.Net.Http.dll /r:System.Management.dll /r:System.ServiceProcess.dll ^
  /r:System.Security.dll /r:System.Web.Extensions.dll ^
  "%HERE%src\*.cs" "%AGENT%\Api.cs" "%AGENT%\Base.cs" "%AGENT%\Screen.cs" "%AGENT%\Rfb.cs" "%AGENT%\Dxgi.cs" ^
  "%AGENT%\H264.cs" "%AGENT%\Clip.cs" "%AGENT%\Native.cs" "%AGENT%\Update.cs" ^
  "%WIN%\src\UpdateSignature.cs" "%HERE%obj\UpdateKey.cs"
if errorlevel 1 (
  echo Build failed.
  exit /b 1
)
if "%~1"=="nodist" (
  echo Built BeamSignIn.exe %VER% ^(not copied to dist^)
  exit /b 0
)
if not exist "%HERE%..\dist" mkdir "%HERE%..\dist"
copy /y "%HERE%bin\BeamSignIn.exe" "%HERE%..\dist\BeamSignIn.exe" >nul
if errorlevel 1 (
  echo Could not copy the build into dist: nothing signed.
  exit /b 1
)
fc /b "%HERE%bin\BeamSignIn.exe" "%HERE%..\dist\BeamSignIn.exe" >nul
if errorlevel 1 (
  echo dist\BeamSignIn.exe is not the new build: nothing signed.
  exit /b 1
)
"%NODE%" "%WIN%\update-key.mjs" sign "%HERE%..\dist\BeamSignIn.exe" %VER% "%HERE%..\dist\BeamSignIn.exe.json" signin
if errorlevel 1 (
  echo Could not sign the build.
  exit /b 1
)
echo Built BeamSignIn.exe %VER%
exit /b 0
