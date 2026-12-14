# Reinstall Loom IDE from the freshly built NSIS installer and start it with
# the debugging port used by scripts/installed-app-eval.mjs.
$ErrorActionPreference = 'Stop'
Get-Process loom-ide, looms -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2
$setup = Join-Path $PSScriptRoot '..\src-tauri\target\release\bundle\nsis\Loom IDE_0.1.0_x64-setup.exe'
Start-Process -FilePath $setup -ArgumentList '/S' -Wait
$exe = Join-Path $env:LOCALAPPDATA 'Loom IDE\loom-ide.exe'
"installed: $((Get-Item $exe).LastWriteTime)"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9333'
Start-Process -FilePath $exe
'started'
