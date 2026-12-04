<#
.SYNOPSIS
  Reset a Windows TEST machine to "AI-DLC was never installed", so the
  first-time setup of AIDLC Studio can be tested again from scratch.

.DESCRIPTION
  Removes what the AI-DLC installers and AIDLC Studio put on
  the machine for the current user:
    - the aidlc CLI (`aidlc uninstall --purge --yes`, then any leftovers in
      %LOCALAPPDATA%\aidlc and ~\.aidlc);
    - bun (~\.bun);
    - the entries they added to the user Path (the old value is saved to a
      file in %TEMP% first);
    - AIDLC Studio in VS Code, VS Code Insiders and Kiro, and its global state;
    - Studio's temporary clone folder;
    - with -Project DIR: AI-DLC's files in that test project;
    - with -Prerequisites: Git and Python 3.12 through winget (packages an
      installer may add), and their user Path entries.
  The machine Path is not changed. Run it as the normal user, not as
  administrator, like the installers.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\reset-test-machine.ps1 -DryRun
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\reset-test-machine.ps1 -Project C:\work\test-pod -Prerequisites
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Yes,
    [string]$Project = "",
    [switch]$Prerequisites,
    [switch]$KeepBun,
    [switch]$KeepExtension
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version 2

$ExtensionId = "AmadeusITGroup.ai-dlc-studio"
$ExtensionStorage = "amadeusitgroup.ai-dlc-studio"
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$UserHome = [Environment]::GetFolderPath("UserProfile")
$LocalAppData = $env:LOCALAPPDATA
$RoamingAppData = $env:APPDATA

$Principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error "Run this in a normal PowerShell window, not as administrator (the installers refuse elevation too)."
    exit 1
}

$script:Planning = $true

# Show the action while planning; run it otherwise.
function Invoke-Step {
    param([string]$Description, [scriptblock]$Action)
    if ($script:Planning) {
        Write-Host "  - $Description"
        return
    }
    Write-Host "> $Description"
    try { & $Action } catch { Write-Warning "failed: ${Description}: $($_.Exception.Message)" }
}

function Remove-ResetItem {
    param([string]$Target)
    if (-not $Target -or $Target.TrimEnd('\') -eq $UserHome.TrimEnd('\')) { return }
    if (-not (Test-Path -LiteralPath $Target)) { return }
    Invoke-Step "remove $Target" { Remove-Item -LiteralPath $Target -Recurse -Force }.GetNewClosure()
}

function Find-Aidlc {
    $command = Get-Command aidlc -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { return $command.Source }
    foreach ($name in @("aidlc.cmd", "aidlc.exe", "aidlc")) {
        $candidate = Join-Path $LocalAppData "aidlc\bin\$name"
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    return $null
}

function Step-Cli {
    $aidlc = Find-Aidlc
    if ($aidlc) {
        Invoke-Step "run '$aidlc uninstall --purge --yes'" {
            & $aidlc uninstall --purge --yes | Out-Host
            # The Windows uninstall can finish removing files after it exits.
            Start-Sleep -Seconds 3
        }.GetNewClosure()
    }
    Remove-ResetItem (Join-Path $LocalAppData "aidlc")
    Remove-ResetItem (Join-Path $UserHome ".aidlc")
}

function Step-Bun {
    if (-not $KeepBun) { Remove-ResetItem (Join-Path $UserHome ".bun") }
}

function Test-UnderFolder {
    param([string]$Entry, [string[]]$Roots)
    $expanded = [Environment]::ExpandEnvironmentVariables($Entry).TrimEnd('\').ToLowerInvariant()
    foreach ($root in $Roots) {
        $r = $root.TrimEnd('\').ToLowerInvariant()
        if ($expanded -eq $r -or $expanded.StartsWith("$r\")) { return $true }
    }
    return $false
}

function Step-UserPath {
    $roots = @((Join-Path $LocalAppData "aidlc"), (Join-Path $UserHome ".aidlc"))
    if (-not $KeepBun) { $roots += (Join-Path $UserHome ".bun") }
    if ($Prerequisites) {
        $roots += @(
            (Join-Path $LocalAppData "Programs\Python\Python312"),
            (Join-Path $LocalAppData "Programs\Git")
        )
    }

    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    if (-not $key) { return }
    try {
        $raw = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if (-not $raw) { return }
        $kind = $key.GetValueKind("Path")
        $entries = @($raw.Split(';') | Where-Object { $_ })
        $removed = @($entries | Where-Object { Test-UnderFolder $_ $roots })
        if ($removed.Count -eq 0) { return }
        $kept = @($entries | Where-Object { -not (Test-UnderFolder $_ $roots) }) -join ';'

        if ($script:Planning) {
            Write-Host "  - remove from the user Path (old value saved to %TEMP%):"
            $removed | ForEach-Object { Write-Host "        $_" }
            return
        }
        $backup = Join-Path $env:TEMP "aidlc-reset-user-path-$Stamp.txt"
        Invoke-Step "save the user Path to $backup" { Set-Content -LiteralPath $backup -Value $raw -Encoding UTF8 }.GetNewClosure()
        Invoke-Step "remove $($removed.Count) AI-DLC entries from the user Path" {
            $key.SetValue("Path", $kept, $kind)
            # Tell Explorer and newly started apps that the environment changed.
            [Environment]::SetEnvironmentVariable("AIDLC_RESET_BROADCAST", "1", "User")
            [Environment]::SetEnvironmentVariable("AIDLC_RESET_BROADCAST", $null, "User")
        }.GetNewClosure()
    } finally {
        $key.Close()
    }
}

function Step-Ide {
    foreach ($app in @("Code", "Code - Insiders", "Code - OSS", "Kiro")) {
        Remove-ResetItem (Join-Path $RoamingAppData "$app\User\globalStorage\$ExtensionStorage")
    }
    if ($KeepExtension) { return }
    foreach ($name in @("code", "code-insiders", "kiro")) {
        $cli = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $cli) { continue }
        $installed = & $cli.Source --list-extensions 2>$null | Where-Object { $_ -ieq $ExtensionId }
        if ($installed) {
            $path = $cli.Source
            Invoke-Step "uninstall AIDLC Studio from '$name'" { & $path --uninstall-extension $ExtensionId | Out-Host }.GetNewClosure()
        }
    }
}

function Step-Temp {
    Remove-ResetItem (Join-Path $env:TEMP "amadeus-aidlc-setup")
}

function Step-Project {
    if (-not $Project) { return }
    $dir = (Resolve-Path -LiteralPath $Project).Path
    $hasInstall = @("aidlc", ".kiro", ".aidlc") | Where-Object { Test-Path -LiteralPath (Join-Path $dir $_) }
    if (-not $hasInstall) {
        Write-Warning "$dir has no AI-DLC install (aidlc\, .kiro\ or .aidlc\); leaving it alone"
        return
    }
    foreach ($entry in @("aidlc", ".kiro", ".aidlc", "AGENTS.md", ".github\hooks\aidlc.json")) {
        Remove-ResetItem (Join-Path $dir $entry)
    }
    foreach ($pattern in @(".github\skills\aidlc*", ".github\agents\aidlc-*")) {
        Get-ChildItem -Path (Join-Path $dir $pattern) -Force -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-ResetItem $_.FullName }
    }
}

function Step-Prerequisites {
    if (-not $Prerequisites) { return }
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        if ($script:Planning) { Write-Host "  - (not done) winget is missing: remove Git and Python 3.12 from Settings > Apps" }
        return
    }
    foreach ($id in @("Git.Git", "Python.Python.3.12")) {
        & winget list --id $id --exact --accept-source-agreements *> $null
        if ($LASTEXITCODE -eq 0) {
            Invoke-Step "run 'winget uninstall --id $id'" { & winget uninstall --id $id --exact --silent | Out-Host }.GetNewClosure()
        }
    }
}

function Invoke-AllSteps {
    Step-Cli
    Step-Bun
    Step-UserPath
    Step-Ide
    Step-Temp
    Step-Project
    Step-Prerequisites
}

Write-Host "This resets AI-DLC on this machine for user ${env:USERNAME}:"
Invoke-AllSteps
if ($DryRun) {
    Write-Host "Dry run: nothing was changed."
    exit 0
}
if (-not $Yes) {
    $answer = Read-Host "Type RESET to continue"
    if ($answer -cne "RESET") {
        Write-Host "Cancelled; nothing was changed."
        exit 1
    }
}

$script:Planning = $false
Invoke-AllSteps
Write-Host ""
Write-Host "Done. Quit the IDE completely and open a NEW PowerShell window before testing,"
Write-Host "so nothing still carries the old Path."
