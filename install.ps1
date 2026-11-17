<#
.SYNOPSIS
  Installs Telegram MCP on Windows: the daemon as a per-user scheduled task and
  the MCP registration for Claude Code and/or Claude Desktop.

.DESCRIPTION
  Build first:   bun run build:windows      (produces dist\telegram-mcp.exe)
  Then:          powershell -ExecutionPolicy Bypass -File .\install.ps1

  The installation directory must already contain config.json, the API
  credential files and a session created with `telegram-mcp.exe --login`
  (see README). The installer never creates, copies or replaces them.

  Windows support is not tested end-to-end yet; see README.
#>
param(
  [ValidateSet('all', 'claude-code', 'claude')]
  [string]$Target = 'all',
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'TelegramMCP')
)

$ErrorActionPreference = 'Stop'
$TaskName = 'TelegramMCP'
$Source = Join-Path $PSScriptRoot 'dist\telegram-mcp.exe'
$Config = Join-Path $InstallDir 'config.json'
$BinDir = Join-Path $InstallDir 'bin'
$Exe = Join-Path $BinDir 'telegram-mcp.exe'
$LogDir = Join-Path $InstallDir 'logs'
$Log = Join-Path $LogDir 'daemon.log'

function Fail([string]$Message) { Write-Host $Message -ForegroundColor Red; exit 1 }

if (-not (Test-Path $Source)) { Fail "Missing $Source. Run: bun run build:windows" }
& $Source --self-test | Out-Null
if ($LASTEXITCODE -ne 0) { Fail 'The built binary failed its self-test.' }

if (-not (Test-Path $Config)) {
  Fail "Missing $Config. Create it from config.example.json, add the API credentials and run 'telegram-mcp.exe --login --config `"$Config`"' first (see README)."
}
$paths = @{}
& $Source --print-paths --config $Config | ForEach-Object {
  $name, $value = $_ -split '=', 2
  $paths[$name] = $value
}
if ($LASTEXITCODE -ne 0) { Fail "Fix $Config and re-run the installer." }
foreach ($required in @($paths.apiIdFile, $paths.apiHashFile, $paths.sessionPath)) {
  if (-not (Test-Path $required)) { Fail "Missing $required. Authorize first (see README); the installer never creates credentials or sessions." }
}

# Private to this user, like the 0700 directory on macOS: no inherited access,
# full control for the user and SYSTEM only.
icacls $InstallDir /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null

# Stop the running daemon so the binary can be replaced. Agent sessions stay
# open: their proxies reconnect to the new daemon on their own.
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}
Get-CimInstance Win32_Process -Filter "Name='telegram-mcp.exe'" |
  Where-Object { $_.ExecutablePath -eq $Exe -and $_.CommandLine -match '--daemon' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500

New-Item -ItemType Directory -Force -Path $BinDir, $LogDir | Out-Null
Copy-Item -Force $Source $Exe

# The daemon: started at logon, restarted after a failure, no time limit.
# `conhost --headless` keeps the console binary from opening a window.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
  -Argument "--headless `"$Exe`" --daemon --config `"$Config`" --log `"$Log`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

$pipe = $paths.socketPath
$up = $false
for ($i = 0; $i -lt 40; $i++) {
  if ([System.IO.Directory]::GetFiles('\\.\pipe\') -contains $pipe) { $up = $true; break }
  Start-Sleep -Milliseconds 250
}
if (-not $up) { Fail "The daemon did not come up. See $Log" }

$McpArgs = @('--connect', '--config', $Config)

if ($Target -in @('all', 'claude-code')) {
  if (Get-Command claude -ErrorAction SilentlyContinue) {
    & claude mcp remove telegram --scope user 2>$null | Out-Null
    & claude mcp add --scope user telegram -- $Exe @McpArgs
    Write-Host 'Registered with Claude Code (user scope).'
  } elseif ($Target -eq 'claude-code') {
    Fail "The 'claude' CLI is not on PATH."
  }
}

if ($Target -in @('all', 'claude')) {
  $desktopConfig = Join-Path $env:APPDATA 'Claude\claude_desktop_config.json'
  if ((Test-Path (Split-Path $desktopConfig)) -or $Target -eq 'claude') {
    New-Item -ItemType Directory -Force -Path (Split-Path $desktopConfig) | Out-Null
    $document = [pscustomobject]@{}
    if (Test-Path $desktopConfig) {
      Copy-Item $desktopConfig "$desktopConfig.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
      $raw = Get-Content -Raw $desktopConfig
      if ($raw.Trim()) { $document = $raw | ConvertFrom-Json }
    }
    if (-not $document.PSObject.Properties['mcpServers']) {
      $document | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})
    }
    $entry = [pscustomobject]@{ command = $Exe; args = $McpArgs }
    $document.mcpServers | Add-Member -NotePropertyName telegram -NotePropertyValue $entry -Force
    $json = $document | ConvertTo-Json -Depth 32
    [System.IO.File]::WriteAllText($desktopConfig, $json, (New-Object System.Text.UTF8Encoding $false))
    Write-Host "Registered with Claude Desktop: $desktopConfig (restart the app)."
  }
}

Write-Host "Telegram MCP daemon is running as scheduled task '$TaskName'; log: $Log"
Write-Host "Restart it with: schtasks /End /TN $TaskName; schtasks /Run /TN $TaskName"
