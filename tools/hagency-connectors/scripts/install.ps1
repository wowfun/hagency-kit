[CmdletBinding()]
param(
  [switch]$SkipBuild,
  [switch]$NoModifyPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$IsWin = [System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT
$PathSep = [System.IO.Path]::PathSeparator

function Normalize-DirPath {
  param([AllowEmptyString()][string]$PathValue)
  if ([string]::IsNullOrWhiteSpace($PathValue)) {
    return ''
  }
  $trimmed = $PathValue.Trim().Trim('"')
  while ($trimmed.Length -gt 1 -and ($trimmed.EndsWith('\') -or $trimmed.EndsWith('/'))) {
    if ($IsWin -and $trimmed.Length -eq 3 -and $trimmed[1] -eq ':') {
      break
    }
    $trimmed = $trimmed.Substring(0, $trimmed.Length - 1)
  }
  if ($IsWin) {
    $trimmed = $trimmed.Replace('/', '\').ToLowerInvariant()
  }
  return $trimmed
}

function Get-EnvPath {
  if ($IsWin) {
    return [string]$env:Path
  }
  return [string]$env:PATH
}

function Set-EnvPath {
  param([AllowEmptyString()][string]$Value)
  if ($IsWin) {
    $env:Path = $Value
  } else {
    $env:PATH = $Value
  }
}

function Test-PathListContains {
  param(
    [AllowEmptyString()][string]$PathList,
    [Parameter(Mandatory = $true)][string]$TargetDir,
    [switch]$ExpandEnvVars
  )
  if ([string]::IsNullOrWhiteSpace($PathList)) {
    return $false
  }
  $normalizedTarget = Normalize-DirPath $TargetDir
  foreach ($entry in ($PathList -split [regex]::Escape([string]$PathSep))) {
    if ([string]::IsNullOrWhiteSpace($entry)) {
      continue
    }
    $candidate = if ($ExpandEnvVars) { [Environment]::ExpandEnvironmentVariables($entry) } else { $entry }
    if ((Normalize-DirPath $candidate) -eq $normalizedTarget) {
      return $true
    }
  }
  return $false
}

function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [string]$WorkingDirectory = ''
  )
  if ($WorkingDirectory) {
    Push-Location -LiteralPath $WorkingDirectory
  }
  try {
    $null | & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw ("Command failed with exit code ${LASTEXITCODE}: $FilePath " + ($Arguments -join ' '))
    }
  } finally {
    if ($WorkingDirectory) {
      Pop-Location
    }
  }
}

function Invoke-NativeCapture {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [string]$WorkingDirectory = '',
    [switch]$AllowFailure
  )
  if ($WorkingDirectory) {
    Push-Location -LiteralPath $WorkingDirectory
  }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $raw = $null | & $FilePath @Arguments 2>$null
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
    if ($WorkingDirectory) {
      Pop-Location
    }
  }
  if (-not $AllowFailure -and $code -ne 0) {
    throw ("Command failed with exit code ${code}: $FilePath " + ($Arguments -join ' '))
  }
  $lines = @()
  foreach ($item in @($raw)) {
    if ($null -ne $item) {
      $text = "$item".Trim()
      if ($text.Length -gt 0) {
        $lines += $text
      }
    }
  }
  return [pscustomobject]@{
    ExitCode = $code
    Lines    = $lines
    LastLine = if ($lines.Count -gt 0) { $lines[$lines.Count - 1] } else { '' }
  }
}

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$WorkspaceRoot = (Resolve-Path -LiteralPath (Join-Path $RepoRoot '../..')).ProviderPath
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'package.json') -PathType Leaf)) {
  throw "Could not locate package.json in $RepoRoot."
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine('Error: node was not found in PATH. Please install Node.js (>=24.0.0) first.')
  exit 1
}

$nodeCheck = Invoke-NativeCapture -FilePath 'node' -Arguments @('-e', 'const r=process.versions.node||"";const pre=r.includes("-");const [maj]=r.split(".").map(n=>parseInt(n,10));if(pre||!(maj>=24)){process.stdout.write("UNSUPPORTED:"+r);process.exit(1)}') -AllowFailure
if ($nodeCheck.ExitCode -ne 0) {
  $foundVer = ($nodeCheck.LastLine -replace '^UNSUPPORTED:', '')
  [Console]::Error.WriteLine("Error: Hagency Connectors requires Node.js >=24.0.0 (found v$foundVer).")
  exit 1
}

$UserEnvFile = $env:HGCN_INSTALL_USER_ENV_FILE
$PnpmHome = $env:PNPM_HOME

if ([string]::IsNullOrWhiteSpace($PnpmHome) -and -not [string]::IsNullOrWhiteSpace($UserEnvFile) -and (Test-Path -LiteralPath $UserEnvFile -PathType Leaf)) {
  $savedEnv = Get-Content -LiteralPath $UserEnvFile -Raw | ConvertFrom-Json
  if ($savedEnv.PSObject.Properties['PNPM_HOME'] -and -not [string]::IsNullOrWhiteSpace($savedEnv.PNPM_HOME)) {
    $PnpmHome = [string]$savedEnv.PNPM_HOME
  }
}

if ([string]::IsNullOrWhiteSpace($PnpmHome) -and $IsWin -and [string]::IsNullOrWhiteSpace($UserEnvFile)) {
  $PnpmHome = [Environment]::GetEnvironmentVariable('PNPM_HOME', 'User')
  if ([string]::IsNullOrWhiteSpace($PnpmHome)) {
    $PnpmHome = [Environment]::GetEnvironmentVariable('PNPM_HOME', 'Machine')
  }
}

if ([string]::IsNullOrWhiteSpace($PnpmHome)) {
  if ($IsWin) {
    $localAppData = if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
      $env:LOCALAPPDATA
    } else {
      [Environment]::GetFolderPath('LocalApplicationData')
    }
    $PnpmHome = Join-Path $localAppData 'pnpm'
  } else {
    $isMac = [System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([System.Runtime.InteropServices.OSPlatform]::OSX)
    if ($isMac) {
      $PnpmHome = Join-Path $HOME 'Library/pnpm'
    } else {
      $xdgData = if (-not [string]::IsNullOrWhiteSpace($env:XDG_DATA_HOME)) {
        $env:XDG_DATA_HOME
      } else {
        Join-Path $HOME '.local/share'
      }
      $PnpmHome = Join-Path $xdgData 'pnpm'
    }
  }
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  foreach ($candidateDir in @((Join-Path $PnpmHome 'bin'), $PnpmHome)) {
    if (-not (Test-Path -LiteralPath $candidateDir -PathType Container)) {
      continue
    }
    $found = $false
    foreach ($name in @('pnpm.exe', 'pnpm.cmd', 'pnpm.ps1', 'pnpm')) {
      if (Test-Path -LiteralPath (Join-Path $candidateDir $name) -PathType Leaf) {
        $found = $true
        break
      }
    }
    if ($found) {
      Set-EnvPath "${candidateDir}${PathSep}$(Get-EnvPath)"
      break
    }
  }
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine('Error: pnpm was not found in PATH. Please install pnpm first (for example: npm install --global pnpm).')
  exit 1
}

$CallerPath = Get-EnvPath

# Node.js engine compatibility is verified above; allow modern pnpm 10/11/12+ without Corepack version-switching.
$env:PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS = 'false'
$env:PNPM_CONFIG_PACKAGE_MANAGER_STRICT = 'false'
$env:npm_config_manage_package_manager_versions = 'false'
$env:npm_config_package_manager_strict = 'false'
$env:PNPM_HOME = $PnpmHome

$pnpmVerCheck = Invoke-NativeCapture -FilePath 'pnpm' -Arguments @('--version') -AllowFailure
$pnpmMajorText = ($pnpmVerCheck.LastLine -split '\.')[0]
$pnpmMajorNum = 0
if ($pnpmVerCheck.ExitCode -ne 0 -or -not [int]::TryParse($pnpmMajorText, [ref]$pnpmMajorNum) -or $pnpmMajorNum -lt 10) {
  [Console]::Error.WriteLine("Error: Hagency Connectors requires pnpm 10 or newer (found $($pnpmVerCheck.LastLine)).")
  exit 1
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ('hgcn-install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

try {
  $binProbe = Invoke-NativeCapture -FilePath 'pnpm' -Arguments @('bin', '-g') -WorkingDirectory $TmpDir -AllowFailure
  if ($binProbe.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($binProbe.LastLine)) {
    $GlobalBin = $binProbe.LastLine
  } else {
    $cfgProbe = Invoke-NativeCapture -FilePath 'pnpm' -Arguments @('config', 'get', 'global-bin-dir') -WorkingDirectory $TmpDir -AllowFailure
    $customBin = $cfgProbe.LastLine
    if ($cfgProbe.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($customBin) -and $customBin -ne 'undefined' -and $customBin -ne 'null') {
      $GlobalBin = $customBin
    } else {
      $verProbe = Invoke-NativeCapture -FilePath 'pnpm' -Arguments @('--version') -WorkingDirectory $TmpDir -AllowFailure
      $majorText = ($verProbe.LastLine -split '\.')[0]
      $majorNum = 0
      if ([int]::TryParse($majorText, [ref]$majorNum) -and $majorNum -ge 11) {
        $GlobalBin = Join-Path $PnpmHome 'bin'
      } else {
        $GlobalBin = $PnpmHome
      }
    }
  }

  New-Item -ItemType Directory -Force -Path $GlobalBin | Out-Null
  if (-not (Test-PathListContains -PathList (Get-EnvPath) -TargetDir $GlobalBin)) {
    Set-EnvPath "${GlobalBin}${PathSep}$(Get-EnvPath)"
  }

  $verifiedProbe = Invoke-NativeCapture -FilePath 'pnpm' -Arguments @('bin', '-g') -WorkingDirectory $TmpDir
  if (-not [string]::IsNullOrWhiteSpace($verifiedProbe.LastLine) -and ((Normalize-DirPath $verifiedProbe.LastLine) -ne (Normalize-DirPath $GlobalBin))) {
    $GlobalBin = $verifiedProbe.LastLine
    New-Item -ItemType Directory -Force -Path $GlobalBin | Out-Null
    if (-not (Test-PathListContains -PathList (Get-EnvPath) -TargetDir $GlobalBin)) {
      Set-EnvPath "${GlobalBin}${PathSep}$(Get-EnvPath)"
    }
  }

  if ($SkipBuild) {
    $cliEntry = Join-Path $RepoRoot 'dist/src/cli.js'
    $coreEntry = Join-Path $WorkspaceRoot 'packages/harness-core/dist/index.js'
    $acpEntry = Join-Path $WorkspaceRoot 'packages/driver-acp/dist/index.js'
    if (-not (Test-Path -LiteralPath $cliEntry -PathType Leaf) -or -not (Test-Path -LiteralPath $coreEntry -PathType Leaf) -or -not (Test-Path -LiteralPath $acpEntry -PathType Leaf)) {
      throw 'compiled dist artifacts are missing. Run .\scripts\install.ps1 without -SkipBuild first.'
    }
  } else {
    Write-Host 'Installing workspace dependencies and building @hagency/connectors...'
    Invoke-Native -FilePath 'pnpm' -Arguments @('install', '--frozen-lockfile') -WorkingDirectory $WorkspaceRoot
    Invoke-Native -FilePath 'pnpm' -Arguments @('--filter', '@hagency/harness-core', '--filter', '@hagency/driver-acp', '--filter', '@hagency/connectors', 'run', 'build') -WorkingDirectory $WorkspaceRoot
  }

  $PackDir = Join-Path $TmpDir 'pack'
  New-Item -ItemType Directory -Force -Path $PackDir | Out-Null
  # pnpm records a file: reference to the installed tarball in its global package.json;
  # keeping the latest archives under $PnpmHome\hagency-connectors ensures subsequent 'pnpm add -g' commands remain valid.
  $PersistDir = Join-Path $PnpmHome 'hagency-connectors'
  New-Item -ItemType Directory -Force -Path $PersistDir | Out-Null
  Write-Host 'Packing local @hagency/connectors tarballs...'
  $packHelper = Join-Path $PSScriptRoot 'pack-local-tarballs.mjs'
  $packProbe = Invoke-NativeCapture -FilePath 'node' -Arguments @($packHelper, $PackDir, $PersistDir) -WorkingDirectory $RepoRoot
  $PersistTarball = $packProbe.LastLine

  Write-Host 'Installing hgcn globally via pnpm...'
  Invoke-Native -FilePath 'pnpm' -Arguments @('add', '--global', '--force', $PersistTarball) -WorkingDirectory $TmpDir

  $PersistedPathUpdated = $false
  if (-not $NoModifyPath -and -not [string]::IsNullOrWhiteSpace($UserEnvFile)) {
    $state = [ordered]@{ PNPM_HOME = ''; Path = '' }
    if (Test-Path -LiteralPath $UserEnvFile -PathType Leaf) {
      $loaded = Get-Content -LiteralPath $UserEnvFile -Raw | ConvertFrom-Json
      if ($loaded.PSObject.Properties['PNPM_HOME']) { $state.PNPM_HOME = [string]$loaded.PNPM_HOME }
      if ($loaded.PSObject.Properties['Path']) { $state.Path = [string]$loaded.Path }
    }
    $changed = $false
    if ($state.PNPM_HOME -ne $PnpmHome) {
      $state.PNPM_HOME = $PnpmHome
      $changed = $true
    }
    if (-not (Test-PathListContains -PathList $state.Path -TargetDir $GlobalBin -ExpandEnvVars)) {
      $state.Path = if ([string]::IsNullOrWhiteSpace($state.Path)) { $GlobalBin } else { "${GlobalBin}${PathSep}$($state.Path)" }
      $changed = $true
      $PersistedPathUpdated = $true
    }
    if ($changed) {
      $parentDir = Split-Path -Parent $UserEnvFile
      if ($parentDir) {
        New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
      }
      [System.IO.File]::WriteAllText($UserEnvFile, ($state | ConvertTo-Json), [System.Text.UTF8Encoding]::new($false))
    }
  } elseif (-not $NoModifyPath -and $IsWin) {
    $regKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try {
      $rawUserPath = ''
      if ($null -ne $regKey) {
        $val = $regKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -ne $val) {
          $rawUserPath = [string]$val
        }
      }
      $machinePath = [string][Environment]::GetEnvironmentVariable('Path', 'Machine')
      $inUser = Test-PathListContains -PathList $rawUserPath -TargetDir $GlobalBin -ExpandEnvVars
      $inMachine = Test-PathListContains -PathList $machinePath -TargetDir $GlobalBin -ExpandEnvVars
      $currentUserPnpmHome = [string][Environment]::GetEnvironmentVariable('PNPM_HOME', 'User')

      if (-not $inUser -and -not $inMachine -and $null -ne $regKey) {
        $newUserPath = if ([string]::IsNullOrWhiteSpace($rawUserPath)) { $GlobalBin } else { "${GlobalBin};${rawUserPath}" }
        $regKey.SetValue('Path', $newUserPath, [Microsoft.Win32.RegistryValueKind]::ExpandString)
        $PersistedPathUpdated = $true
      }
      if ($PersistedPathUpdated -or [string]::IsNullOrWhiteSpace($currentUserPnpmHome)) {
        # Also broadcasts WM_SETTINGCHANGE for user Environment changes.
        [Environment]::SetEnvironmentVariable('PNPM_HOME', $PnpmHome, 'User')
      }
    } finally {
      if ($null -ne $regKey) {
        $regKey.Dispose()
      }
    }
  }

  $hgcnCmd = Get-Command hgcn -ErrorAction SilentlyContinue
  if ($null -eq $hgcnCmd) {
    throw "hgcn executable was not found in $GlobalBin after installation."
  }
  $resolvedCmdDir = Normalize-DirPath (Split-Path -Parent $hgcnCmd.Source)
  if ($resolvedCmdDir -ne (Normalize-DirPath $GlobalBin)) {
    throw "PATH resolves hgcn to $($hgcnCmd.Source) instead of $GlobalBin (PATH shadowing conflict)."
  }

  $verOut = Invoke-NativeCapture -FilePath 'hgcn' -Arguments @('version') -WorkingDirectory $TmpDir
  $jsonLines = @($verOut.Lines | Where-Object { $_.StartsWith('{') })
  if ($jsonLines.Count -eq 0) {
    throw ("Unexpected hgcn version output: " + ($verOut.Lines -join "`n"))
  }
  $envelope = $jsonLines[$jsonLines.Count - 1] | ConvertFrom-Json
  if ($envelope.state -ne 'completed' -or $envelope.result.package -ne '@hagency/connectors') {
    throw ("Unexpected hgcn version response: " + $jsonLines[$jsonLines.Count - 1])
  }
  $installedVersion = if ($envelope.result.packageVersion) { $envelope.result.packageVersion } else { $envelope.packageVersion }

  Write-Host "Installed hgcn $installedVersion ($($hgcnCmd.Source))"
  if ($NoModifyPath -and -not (Test-PathListContains -PathList $CallerPath -TargetDir $GlobalBin)) {
    Write-Host "Add $GlobalBin to your user PATH to invoke hgcn in future terminals (-NoModifyPath skipped environment edits)."
  } elseif ($PersistedPathUpdated -or -not (Test-PathListContains -PathList $CallerPath -TargetDir $GlobalBin)) {
    Write-Host "Added $GlobalBin to PATH for this PowerShell session and future terminals."
  }
  Write-Host "Next: run 'hgcn setup' once for a new instance, or 'hgcn doctor' for an existing instance."
} finally {
  Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
