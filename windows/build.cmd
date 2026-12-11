@echo off
rem Builds Beam.exe with the C# compiler that ships with .NET Framework 4.8 (no SDK needed).
rem Output: windows\bin\Beam.exe, copied to dist\Beam.exe, plus dist\Beam.exe.json with the version and the build's
rem signature (the server offers the update to installed apps once both exist). The version lives in src\Version.cs.
rem The WebView2 SDK in lib\webview2 (see its README) is embedded in the exe, so Beam.exe stays one file.
setlocal
set "HERE=%~dp0"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
rem (1.21) Windows' own notifications: WinRT's metadata (every Windows 10/11 has it) and .NET's bridges to it.
for %%f in ("%CSC%") do set "NETFX=%%~dpf"
set "NETFX=%NETFX:~0,-1%"
set "WINMD=%WINDIR%\System32\WinMetadata"
if not exist "%CSC%" (
  echo .NET Framework 4.x C# compiler not found.
  exit /b 1
)
set "ICON=%HERE%..\scripts\beam.ico"
set "WV=%HERE%lib\webview2"
if not exist "%WV%\Microsoft.Web.WebView2.Core.dll" (
  echo The WebView2 SDK is missing from lib\webview2 ^(see lib\webview2\README.md^).
  exit /b 1
)
set "VER="
for /f tokens^=2^ delims^=^" %%a in ('findstr /c:"const string Text" "%HERE%src\Version.cs"') do set "VER=%%a"
if not defined VER (
  echo Could not read the version from src\Version.cs
  exit /b 1
)
if not exist "%HERE%bin" mkdir "%HERE%bin"

rem Signed updates (1.7.3): the public half of the signing key goes into the exe, a signature into dist\Beam.exe.json
rem (update-key.mjs; the key is %USERPROFILE%\.beam\windows-update-key.pem unless BEAM_UPDATE_KEY says otherwise).
set "NODE="
for /f "delims=" %%n in ('where node 2^>nul') do if not defined NODE set "NODE=%%n"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo Node.js is needed to sign the build ^(update-key.mjs^).
  exit /b 1
)
"%NODE%" "%HERE%update-key.mjs" public-cs "%HERE%obj\UpdateKey.cs"
if errorlevel 1 (
  echo Could not prepare the update-signing key.
  exit /b 1
)

rem (1.22) The input helper (helper\BeamInput.cs; remote control into administrator windows): BeamInput.exe with
rem uiAccess, embedded in Beam.exe for each PC's setup, and BeamInput-test.exe, the same without uiAccess (Windows starts
rem a uiAccess exe only from Program Files, signed and trusted: the tests use this one). Both, and Beam.exe after (the
rem helper takes only Beam signed like itself), are signed with the builder's own certificate: helper-sign.ps1 makes it
rem the first time, %USERPROFILE%\.beam\input-helper-signing.pfx unless BEAM_HELPER_CERT says otherwise.
set "HELPER_CERT=%BEAM_HELPER_CERT%"
if not defined HELPER_CERT set "HELPER_CERT=%USERPROFILE%\.beam\input-helper-signing.pfx"
set "SIGN=powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%HERE%helper-sign.ps1" -Pfx "%HELPER_CERT%""
if not exist "%HERE%obj" mkdir "%HERE%obj"
"%CSC%" /nologo /target:winexe /platform:anycpu /optimize+ /warn:4 /langversion:5 /codepage:65001 ^
  /out:"%HERE%bin\BeamInput.exe" /win32manifest:"%HERE%helper\helper.manifest" /r:System.dll /r:System.Core.dll "%HERE%helper\BeamInput.cs"
if errorlevel 1 (
  echo Build failed ^(the input helper^).
  exit /b 1
)
"%CSC%" /nologo /target:winexe /platform:anycpu /optimize+ /warn:4 /langversion:5 /codepage:65001 ^
  /out:"%HERE%bin\BeamInput-test.exe" /win32manifest:"%HERE%helper\helper-test.manifest" /r:System.dll /r:System.Core.dll "%HERE%helper\BeamInput.cs"
if errorlevel 1 (
  echo Build failed ^(the input helper's test copy^).
  exit /b 1
)
%SIGN% -Files "%HERE%bin\BeamInput.exe;%HERE%bin\BeamInput-test.exe" -CerOut "%HERE%obj\helper-signer.cer"
if errorlevel 1 (
  echo Could not sign the input helper.
  exit /b 1
)

"%CSC%" /nologo /target:winexe /platform:anycpu /optimize+ /warn:4 /langversion:5 /codepage:65001 ^
  /out:"%HERE%bin\Beam.exe" ^
  /win32icon:"%ICON%" ^
  /win32manifest:"%HERE%app.manifest" ^
  /resource:"%ICON%",Beam.icon.ico ^
  /resource:"%WV%\Microsoft.Web.WebView2.Core.dll",Beam.webview2.Core.dll ^
  /resource:"%WV%\Microsoft.Web.WebView2.WinForms.dll",Beam.webview2.WinForms.dll ^
  /resource:"%WV%\x64\WebView2Loader.dll",Beam.webview2.x64.WebView2Loader.dll ^
  /resource:"%WV%\x86\WebView2Loader.dll",Beam.webview2.x86.WebView2Loader.dll ^
  /resource:"%WV%\arm64\WebView2Loader.dll",Beam.webview2.arm64.WebView2Loader.dll ^
  /resource:"%HERE%rc\rc-host.html",Beam.rc.rc-host.html ^
  /resource:"%HERE%rc\rc-host.js",Beam.rc.rc-host.js ^
  /resource:"%HERE%rc\rc-sound.js",Beam.rc.rc-sound.js ^
  /resource:"%HERE%rc\kvm-link.html",Beam.rc.kvm-link.html ^
  /resource:"%HERE%rc\kvm-link.js",Beam.rc.kvm-link.js ^
  /resource:"%HERE%bin\BeamInput.exe",Beam.helper.BeamInput.exe ^
  /resource:"%HERE%obj\helper-signer.cer",Beam.helper.signer.cer ^
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll ^
  /r:System.Net.Http.dll /r:System.Web.Extensions.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:System.Security.dll /r:System.ServiceProcess.dll ^
  /r:"%WINMD%\Windows.Data.winmd" /r:"%WINMD%\Windows.UI.winmd" /r:"%WINMD%\Windows.Foundation.winmd" ^
  /r:"%NETFX%\System.Runtime.dll" /r:"%NETFX%\System.Runtime.WindowsRuntime.dll" /r:"%NETFX%\System.Runtime.InteropServices.WindowsRuntime.dll" ^
  /r:"%WV%\Microsoft.Web.WebView2.Core.dll" /r:"%WV%\Microsoft.Web.WebView2.WinForms.dll" ^
  /r:System.Management.dll /r:System.Xml.dll ^
  "%HERE%src\*.cs" "%HERE%obj\UpdateKey.cs" "%HERE%..\work-agent\src\Health.cs" "%HERE%..\work-agent\src\Security.cs" "%HERE%..\work-agent\src\Inventory.cs" "%HERE%..\work-agent\src\Logons.cs" "%HERE%..\work-agent\src\Sessions.cs" "%HERE%..\work-agent\src\RemoteSessions.cs"
if errorlevel 1 (
  echo Build failed.
  exit /b 1
)
%SIGN% -Files "%HERE%bin\Beam.exe"
if errorlevel 1 (
  echo Built Beam.exe but could not sign it ^(its code signature, for the input helper^).
  exit /b 1
)

if not exist "%HERE%..\dist" mkdir "%HERE%..\dist"
copy /y "%HERE%bin\Beam.exe" "%HERE%..\dist\Beam.exe" >nul
if errorlevel 1 (
  echo Built bin\Beam.exe but could not copy it to dist\ ^(is Beam running?^)
  exit /b 1
)
"%NODE%" "%HERE%update-key.mjs" sign "%HERE%..\dist\Beam.exe" %VER% "%HERE%..\dist\Beam.exe.json"
if errorlevel 1 (
  echo Built Beam.exe but could not sign it.
  exit /b 1
)
echo Built Beam %VER%: "%HERE%bin\Beam.exe", copied to dist\Beam.exe (+ dist\Beam.exe.json, signed)
