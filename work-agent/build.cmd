@echo off
rem Builds Beam's work agent (Beam 1.46) with the C# compiler that ships with .NET Framework 4.8, like windows\build.cmd.
rem Output: work-agent\bin\BeamWork.exe, copied to dist\BeamWork.exe, plus dist\BeamWork.exe.json (version, SHA-256,
rem size, signature over "beam-work-update\n...": windows\update-key.mjs ... work). The agents on the work PCs install only
rem a build signed with the key whose public half is in them. The version lives in src\Base.cs (Version.Text).
setlocal
set "HERE=%~dp0"
set "WIN=%HERE%..\windows"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo .NET Framework 4.x C# compiler not found.
  exit /b 1
)
set "VER="
for /f tokens^=2^ delims^=^" %%a in ('findstr /c:"public const string Text" "%HERE%src\Base.cs"') do set "VER=%%a"
if not defined VER (
  echo Could not read the version from src\Base.cs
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
"%CSC%" /nologo /target:exe /platform:anycpu /optimize+ /warn:4 /langversion:5 /codepage:65001 ^
  /out:"%HERE%bin\BeamWork.exe" ^
  /r:System.dll /r:System.Core.dll /r:System.Net.Http.dll /r:System.Management.dll /r:System.ServiceProcess.dll ^
  /r:System.Security.dll /r:System.Web.Extensions.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll ^
  "%HERE%src\*.cs" "%WIN%\src\UpdateSignature.cs" "%HERE%obj\UpdateKey.cs"
if errorlevel 1 (
  echo Build failed.
  exit /b 1
)
if not exist "%HERE%..\dist" mkdir "%HERE%..\dist"
copy /y "%HERE%bin\BeamWork.exe" "%HERE%..\dist\BeamWork.exe" >nul
rem (1.7.0) a copy that failed (an antivirus holding the new build: ESET did on 2026-12-11) must not sign the old file
rem as the new version: the agents would be offered it again and again
if errorlevel 1 (
  echo Could not copy the build into dist: nothing signed.
  exit /b 1
)
fc /b "%HERE%bin\BeamWork.exe" "%HERE%..\dist\BeamWork.exe" >nul
if errorlevel 1 (
  echo dist\BeamWork.exe is not the new build: nothing signed.
  exit /b 1
)
"%NODE%" "%WIN%\update-key.mjs" sign "%HERE%..\dist\BeamWork.exe" %VER% "%HERE%..\dist\BeamWork.exe.json" work
if errorlevel 1 (
  echo Could not sign the build.
  exit /b 1
)
echo Built BeamWork.exe %VER%
exit /b 0
