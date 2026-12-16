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
    - with -Project DIR: AI-DLC's files in that test project: aidlc\, the
      .aidlc\ engine folder, the files `aidlc config` recorded in its
      manifest (in .kiro\, .github\, ...) and the manifest's
      .kiro\tools\data\ folder, its blocks in AGENTS.md, .gitignore and
      .github\copilot-instructions.md, .vscode\settings.json when it holds
      only AI-DLC's settings, and the folders this leaves empty. The
      project's own files in .kiro\ (steering, specs, hooks, settings) and in
      AGENTS.md are kept; a .kiro\ with no manifest is left alone. DIR cannot
      be the home folder, whose .kiro\ is the IDE's user configuration;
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

$ProjectDir = ""
if ($Project) {
    if (-not (Test-Path -LiteralPath $Project -PathType Container)) {
        Write-Error "$Project is not a folder." -ErrorAction Continue
        exit 2
    }
    $resolved = (Resolve-Path -LiteralPath $Project).ProviderPath
    $ProjectDir = $resolved.TrimEnd('\', '/')
    $root = ([string][IO.Path]::GetPathRoot($resolved)).TrimEnd('\', '/')
    if (-not $ProjectDir -or $ProjectDir -ieq $root -or $ProjectDir -ieq $UserHome.TrimEnd('\', '/')) {
        Write-Error "Refusing -Project ${Project}: it is not a project folder (the home folder's .kiro\ is the IDE's user configuration)." -ErrorAction Continue
        exit 2
    }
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

function Get-JsonValue {
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($property) { return $property.Value }
    return $null
}

# What `aidlc config` recorded in the engine folders' manifests: the files it
# installed outside the folders removed whole, in .kiro\ (which also holds
# the project's own steering, specs and hooks) and elsewhere (e.g. the GitHub
# Copilot skills, agents and hooks under .github\), and the settings it added
# to .vscode\settings.json.
function Read-AidlcManifests {
    param([string]$Dir)
    $files = New-Object System.Collections.Generic.List[string]
    $kiroFiles = New-Object System.Collections.Generic.List[string]
    $settings = New-Object System.Collections.Generic.List[string]
    $kiroManifest = $false
    foreach ($engine in @(".kiro", ".aidlc")) {
        $manifest = Join-Path $Dir "$engine\tools\data\aidlc-manifest.json"
        if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { continue }
        try {
            $data = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
        } catch {
            Write-Warning "could not read ${manifest}: $($_.Exception.Message)"
            continue
        }
        if ($engine -eq ".kiro") { $kiroManifest = $true }
        $map = Get-JsonValue $data "files"
        if ($map) {
            foreach ($name in @($map.PSObject.Properties | ForEach-Object { $_.Name })) {
                if ($name -match '^(aidlc|\.aidlc)/' -or $name.Contains('..') -or $name.StartsWith('/')) { continue }
                $file = Join-Path $Dir ($name -replace '/', '\')
                if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { continue }
                if ($name.StartsWith('.kiro/')) { $kiroFiles.Add($file) } else { $files.Add($file) }
            }
        }
        $vscode = Get-JsonValue (Get-JsonValue $data "rootContributions") ".vscode/settings.json"
        $entries = Get-JsonValue $vscode "entries"
        if ($entries) {
            foreach ($key in @($entries.PSObject.Properties | ForEach-Object { $_.Name })) { $settings.Add($key) }
        }
    }
    return [pscustomobject]@{
        Files        = @($files | Sort-Object -Unique)
        KiroFiles    = @($kiroFiles | Sort-Object -Unique)
        KiroManifest = $kiroManifest
        Settings     = @($settings | Sort-Object -Unique)
    }
}

# Remove the folders of the given files that are now empty, deepest first, up
# to and including $Top (e.g. .kiro\). Folders still holding a file are kept.
function Remove-EmptiedFolders {
    param([string[]]$Files, [string]$Top)
    $top = $Top.TrimEnd('\', '/')
    $folders = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in $Files) {
        $folder = Split-Path -Parent $file
        while ($folder -and $folder.Length -ge $top.Length -and $folder.StartsWith($top, [StringComparison]::OrdinalIgnoreCase)) {
            [void]$folders.Add($folder)
            if ($folder.Length -eq $top.Length) { break }
            $folder = Split-Path -Parent $folder
        }
    }
    foreach ($folder in @($folders | Sort-Object { $_.Length } -Descending)) {
        if ((Test-Path -LiteralPath $folder -PathType Container) -and
            -not (Get-ChildItem -LiteralPath $folder -Force | Select-Object -First 1)) {
            Remove-Item -LiteralPath $folder -Force
        }
    }
}

# The lines without AI-DLC's managed blocks (`BEGIN AI-DLC:<marker>` ...
# `END AI-DLC:<marker>`) and without the `aidlc/` entry Studio adds to .gitignore.
function Remove-AidlcLines {
    param([string[]]$Lines)
    $kept = New-Object System.Collections.Generic.List[string]
    $skip = $false
    $studio = $false
    foreach ($line in $Lines) {
        if ($skip) {
            if ($line -match 'END AI-DLC:') { $skip = $false }
            continue
        }
        if ($line -match 'BEGIN AI-DLC:') { $skip = $true; continue }
        if ($line -eq '# Amadeus AIDLC working directory') { $studio = $true; continue }
        if ($studio -and $line -eq 'aidlc/') { $studio = $false; continue }
        $studio = $false
        $kept.Add($line)
    }
    # Unrolled: callers collect the lines with @(...).
    return $kept.ToArray()
}

# Remove AI-DLC's lines from a file the project shares with it, and the file
# when nothing else is left.
function Clear-SharedFile {
    param([string]$File)
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return }
    $lines = @(Get-Content -LiteralPath $File -Encoding UTF8)
    $kept = @(Remove-AidlcLines $lines)
    if ($kept.Count -eq $lines.Count) { return }
    if (-not ($kept -join '').Trim()) {
        Remove-ResetItem $File
        return
    }
    Invoke-Step "remove the AI-DLC lines from $File" {
        [IO.File]::WriteAllLines($File, [string[]]$kept)
    }.GetNewClosure()
}

# Remove .vscode\settings.json when it holds only the settings AI-DLC added.
function Clear-VsCodeSettings {
    param([string]$File, [string[]]$Keys)
    if ($Keys.Count -eq 0 -or -not (Test-Path -LiteralPath $File -PathType Leaf)) { return }
    $ours = 0
    $others = 0
    foreach ($line in @(Get-Content -LiteralPath $File -Encoding UTF8)) {
        if ($line -match '^\s*[{}]?\s*$') { continue }
        $matched = $false
        foreach ($key in $Keys) {
            if ($line.Contains('"' + $key + '":')) { $matched = $true; break }
        }
        if ($matched) { $ours++ } else { $others++ }
    }
    if ($ours -eq 0) { return }
    if ($others -eq 0) {
        Remove-ResetItem $File
    } elseif ($script:Planning) {
        Write-Host "  - (not done) $File has other settings: remove $($Keys -join ' ') from it by hand if needed"
    }
}

function Step-Project {
    if (-not $ProjectDir) { return }
    $dir = $ProjectDir
    $hasInstall = @("aidlc", ".kiro", ".aidlc") | Where-Object { Test-Path -LiteralPath (Join-Path $dir $_) }
    if (-not $hasInstall) {
        Write-Warning "$dir has no AI-DLC install (aidlc\, .kiro\ or .aidlc\); leaving it alone"
        return
    }

    $recorded = Read-AidlcManifests $dir
    $files = $recorded.Files
    if ($files.Count -gt 0) {
        $folders = @($files | ForEach-Object { $_.Substring($dir.Length).TrimStart('\', '/').Split([char[]]'\/')[0] } |
            Sort-Object -Unique) -join ' '
        Invoke-Step "remove the $($files.Count) files AI-DLC recorded in $folders" {
            foreach ($file in $files) { Remove-Item -LiteralPath $file -Force }
        }.GetNewClosure()
    }
    $kiro = Join-Path $dir ".kiro"
    if ($recorded.KiroManifest) {
        $kiroFiles = $recorded.KiroFiles
        if ($kiroFiles.Count -gt 0) {
            Invoke-Step "remove the $($kiroFiles.Count) files AI-DLC recorded in .kiro" {
                foreach ($file in $kiroFiles) { Remove-Item -LiteralPath $file -Force }
            }.GetNewClosure()
        }
        # The manifest's own folder: the data `aidlc config` generates, not listed in it.
        $data = Join-Path $kiro "tools\data"
        Remove-ResetItem $data
        $emptied = @($kiroFiles) + @(Join-Path $data "aidlc-manifest.json")
        # A closure does not see this script's functions: take this one along.
        $removeEmptied = ${function:Remove-EmptiedFolders}
        Invoke-Step "remove the folders left empty in .kiro (the project's own files stay)" {
            & $removeEmptied $emptied $kiro
        }.GetNewClosure()
    } elseif ((Test-Path -LiteralPath $kiro -PathType Container) -and $script:Planning) {
        Write-Host "  - (not done) $kiro has no AI-DLC manifest: its files are left as they are"
    }
    Clear-VsCodeSettings (Join-Path $dir ".vscode\settings.json") $recorded.Settings
    Clear-SharedFile (Join-Path $dir ".gitignore")
    Clear-SharedFile (Join-Path $dir ".github\copilot-instructions.md")
    Clear-SharedFile (Join-Path $dir "AGENTS.md")

    foreach ($entry in @("aidlc", ".aidlc")) {
        Remove-ResetItem (Join-Path $dir $entry)
    }
    # An install without a manifest: its usual GitHub Copilot files.
    if ($files.Count -eq 0) {
        Remove-ResetItem (Join-Path $dir ".github\hooks\aidlc.json")
        foreach ($pattern in @(".github\skills\aidlc*", ".github\agents\aidlc-*")) {
            Get-ChildItem -Path (Join-Path $dir $pattern) -Force -ErrorAction SilentlyContinue |
                ForEach-Object { Remove-ResetItem $_.FullName }
        }
    }

    $roots = @(@(".github", ".vscode") | ForEach-Object { Join-Path $dir $_ } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Container })
    if ($roots.Count -gt 0) {
        Invoke-Step "remove the folders left empty in .github\ and .vscode\" {
            foreach ($root in $roots) {
                # Deepest first, so a folder emptied by its children goes too.
                $folders = @(Get-ChildItem -LiteralPath $root -Directory -Recurse -Force -ErrorAction SilentlyContinue |
                    Sort-Object { $_.FullName.Length } -Descending) + @(Get-Item -LiteralPath $root -Force)
                foreach ($folder in $folders) {
                    if (-not (Get-ChildItem -LiteralPath $folder.FullName -Force | Select-Object -First 1)) {
                        Remove-Item -LiteralPath $folder.FullName -Force
                    }
                }
            }
        }.GetNewClosure()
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
