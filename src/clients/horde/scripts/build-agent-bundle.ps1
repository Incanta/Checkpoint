<#
.SYNOPSIS
Builds a Horde agent with the Checkpoint JobDriver inside, as one zip.

.DESCRIPTION
Horde's server image ships empty agent tool folders, so an agent has to be built from the engine's
Horde source. This publishes HordeAgent framework-dependent (it runs under `dotnet` on Linux and
Windows alike), builds the Checkpoint-patched JobDriver with jobdriver/build.ps1, and puts the
JobDriver in the agent's JobDriver/ folder, where the agent looks for it.

The Checkpoint CLI is not bundled: CI builds the CLI from the commit under test and points the
agent at it with CHECKPOINT_CLI and CHECKPOINT_DAEMON_BIN, so this zip only needs rebuilding when
the JobDriver patch or the Horde version changes.

The output, artifacts/horde-agent-checkpoint_horde-<HordeVersion>.zip, is what the Horde
integration workflow's lifecycle job downloads, from the URL in the HORDE_AGENT_URL secret (see
.github/workflows/horde-integration.yaml). It is built from Epic's source, so host it privately.

.PARAMETER EngineDir
Unreal Engine checkout root containing Horde source. Defaults to HORDE_ENGINE_DIR.

.PARAMETER HordeVersion
Horde release the agent is built from, used in the zip name. Defaults to the engine's Major.Minor
from Engine/Build/Build.version.

.EXAMPLE
./scripts/build-agent-bundle.ps1 -EngineDir E:/epic/engine/UE_Incanta
#>
param(
  [string]$EngineDir = $env:HORDE_ENGINE_DIR,
  [string]$HordeVersion = ""
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$artifactsDir = Join-Path $root "artifacts"

if (-not $EngineDir) {
  throw "EngineDir is required. Pass -EngineDir or set the HORDE_ENGINE_DIR environment variable."
}
$agentProject = Join-Path $EngineDir "Engine/Source/Programs/Horde/HordeAgent/HordeAgent.csproj"
if (-not (Test-Path $agentProject)) { throw "No HordeAgent source found at '$agentProject'." }

if (-not $HordeVersion) {
  $buildVersion = Get-Content (Join-Path $EngineDir "Engine/Build/Build.version") -Raw | ConvertFrom-Json
  $HordeVersion = "$($buildVersion.MajorVersion).$($buildVersion.MinorVersion)"
}

# Same SDK lookup as jobdriver/build.ps1: a system .NET 10+ SDK, else the engine-bundled one
$dotnet = "dotnet"
$sdkOk = $false
try {
  $sdks = & dotnet --list-sdks 2>$null
  $sdkOk = [bool]($sdks | Where-Object { $_ -match "^(1[0-9])\." })
} catch { }
if (-not $sdkOk) {
  $bundled = Join-Path $EngineDir "Engine/Binaries/ThirdParty/DotNet/10.0/win-x64/dotnet.exe"
  if (Test-Path $bundled) { $dotnet = $bundled } else { throw "No .NET 10+ SDK found." }
}

# 1. The Checkpoint JobDriver (artifacts/jobdriver/JobDriver)
& (Join-Path $root "jobdriver/build.ps1") -HordeEngineDir $EngineDir
$jobDriverDir = Join-Path $artifactsDir "jobdriver/JobDriver"
if (-not (Test-Path (Join-Path $jobDriverDir "JobDriver.dll"))) { throw "JobDriver build produced no JobDriver.dll." }

# 2. The agent, framework-dependent and portable
$agentDir = Join-Path $artifactsDir "horde-agent"
if (Test-Path $agentDir) { Remove-Item $agentDir -Recurse -Force }
Write-Host "Publishing HordeAgent..."
& $dotnet publish $agentProject -c Release -o $agentDir --self-contained false
if ($LASTEXITCODE -ne 0) { throw "HordeAgent publish failed" }

# 3. The JobDriver goes where the agent loads it from: <agent>/JobDriver/JobDriver.dll
$driverDest = Join-Path $agentDir "JobDriver"
if (Test-Path $driverDest) { Remove-Item $driverDest -Recurse -Force }
Copy-Item $jobDriverDir $driverDest -Recurse

$zip = Join-Path $artifactsDir "horde-agent-checkpoint_horde-$HordeVersion.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Write-Host "Writing $zip..."
Compress-Archive -Path (Join-Path $agentDir "*") -DestinationPath $zip

Write-Host "Done: $zip"
