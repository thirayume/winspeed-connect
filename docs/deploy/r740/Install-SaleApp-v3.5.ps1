<#
.SYNOPSIS
  WorldFert Sale-App v3.5.0 — One-Command Fresh Server Installer (Single-Host & Split-Host)

.DESCRIPTION
  Installs or bootstraps Sale-App v3.5.0 on Windows Server with WSL Ubuntu + Docker CE.
  Supports:
    -Mode single          : Full stack (Backend + Frontend + Caddy Edge) on one server (default)
    -Mode split-backend   : Isolated Backend + Migrator bound only to private LAN/VPN IP
    -Mode split-frontend  : Frontend + Caddy Edge reverse-proxying to Backend over private LAN/VPN

  Never prints or logs generated secrets. Never overwrites an existing .env file unless
  -ForceRegenerateSecrets is explicitly specified.

.EXAMPLE
  .\Install-SaleApp-v3.5.ps1 -Mode single -Environment prod -SqlServer 172.16.30.169 -DbName dbwins_worldfert9 -AppDomain 172.16.30.169 -DryRun
#>
[CmdletBinding()]
param(
  [ValidateSet('single', 'split-backend', 'split-frontend')][string]$Mode = 'single',
  [ValidateSet('prod', 'uat')][string]$Environment = 'prod',
  [string]$InstallRoot = 'D:\SaleApp',
  [string]$SqlServer = '172.16.30.169',
  [int]$SqlPort = 1433,
  [string]$ExpectedServerName = 'R740-SRV\SQL2008',
  [string]$DbName = '',
  [string]$AppDomain = '',
  [string]$PublicDomain = '',
  [string]$BackendBindIp = '127.0.0.1',
  [int]$BackendPort = 3000,
  [string]$BackendUpstreamUrl = '',
  [string]$Distro = 'Ubuntu',
  [switch]$DryRun,
  [switch]$SkipHostSetup,
  [switch]$SkipScheduledTasks,
  [switch]$SkipMigrations,
  [switch]$ForceRegenerateSecrets
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..\..')).Path
$envRoot = [IO.Path]::Combine($InstallRoot, $Environment)
$configDir = [IO.Path]::Combine($envRoot, 'config')
$logsDir = [IO.Path]::Combine($envRoot, 'deploy-logs')
$appDir = [IO.Path]::Combine($envRoot, 'app')
$envFile = [IO.Path]::Combine($configDir, '.env')
$migratorEnvFile = [IO.Path]::Combine($configDir, '.env.migrator.local')
$composeProject = "saleapp-$Environment"

if (-not $DbName) {
  $DbName = if ($Environment -eq 'uat') { 'dbwins_worldfert9_uat' } else { 'dbwins_worldfert9' }
}
if (-not $AppDomain) {
  $AppDomain = $SqlServer
}
if ($Mode -eq 'split-frontend' -and -not $BackendUpstreamUrl) {
  throw 'ERROR: -BackendUpstreamUrl is required when -Mode split-frontend (e.g. http://172.16.30.169:3000).'
}

function Write-Step([string]$msg) {
  Write-Host ''
  Write-Host "==> $msg" -ForegroundColor Cyan
}

function New-RandomSecret([int]$bytes = 32) {
  $buf = New-Object byte[] $bytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($buf) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($buf)
}

function New-HexSecret([int]$bytes = 32) {
  $buf = New-Object byte[] $bytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($buf) } finally { $rng.Dispose() }
  return ([BitConverter]::ToString($buf) -replace '-', '').ToLowerInvariant()
}

function ConvertTo-WslPath([string]$winPath) {
  $full = [IO.Path]::GetFullPath($winPath)
  $drive = $full.Substring(0, 1).ToLowerInvariant()
  $rest = ($full.Substring(2) -replace '\\', '/')
  return "/mnt/$drive$rest"
}

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

Write-Host '================================================================' -ForegroundColor Green
Write-Host ' WorldFert Sale-App v3.5.0 Fresh Server Installer' -ForegroundColor Green
Write-Host '================================================================' -ForegroundColor Green
Write-Host "  Mode         : $Mode"
Write-Host "  Environment  : $Environment"
Write-Host "  InstallRoot  : $envRoot"
Write-Host "  SqlServer    : ${SqlServer}:${SqlPort} ($ExpectedServerName)"
Write-Host "  Database     : $DbName"
Write-Host "  AppDomain    : $AppDomain"
if ($PublicDomain) { Write-Host "  PublicDomain : $PublicDomain" }
if ($Mode -eq 'split-backend') { Write-Host "  BackendBind  : ${BackendBindIp}:${BackendPort}" }
if ($Mode -eq 'split-frontend') { Write-Host "  UpstreamUrl  : $BackendUpstreamUrl" }
Write-Host "  DryRun       : $DryRun"

# ── Step 1: Prerequisites ──────────────────────────────────────
Write-Step 'Step 1/7: Checking prerequisites'
$wslExe = Join-Path $env:SystemRoot 'System32\wsl.exe'
$hasWsl = Test-Path $wslExe
$hasGit = [bool](Get-Command git -ErrorAction SilentlyContinue)
$isAdmin = Test-IsAdmin
Write-Host ("  Administrator : $isAdmin")
Write-Host ("  wsl.exe       : $hasWsl")
Write-Host ("  git           : $hasGit")
Write-Host ("  RepoRoot      : $repoRoot")

if (-not $DryRun) {
  if (-not $isAdmin) { throw 'ERROR: Run this installer from an elevated (Administrator) PowerShell.' }
  if (-not $hasWsl) { throw 'ERROR: wsl.exe is not installed. Enable WSL2 and Ubuntu first.' }
  if (-not $hasGit) { throw 'ERROR: git is not installed on this server.' }
  $null = & $wslExe -d $Distro -u root --exec docker --version
  if ($LASTEXITCODE -ne 0) { throw "ERROR: Docker CE is not available inside WSL distro '$Distro'." }
  if ($Mode -ne 'split-frontend') {
    $tcp = Test-NetConnection -ComputerName $SqlServer -Port $SqlPort -WarningAction SilentlyContinue
    if (-not $tcp.TcpTestSucceeded) {
      throw "ERROR: Cannot reach SQL Server TCP endpoint ${SqlServer}:${SqlPort}."
    }
    Write-Host "  SQL TCP check : OK (${SqlServer}:${SqlPort})" -ForegroundColor Green
  }
}

# ── Step 2: Host Setup ─────────────────────────────────────────
Write-Step 'Step 2/7: Windows/WSL host configuration'
$hostScript = Join-Path $scriptDir 'host\Set-SaleAppHost.ps1'
if ($SkipHostSetup) {
  Write-Host '  Skipped (-SkipHostSetup).'
} elseif (-not (Test-Path $hostScript)) {
  Write-Host '  host\Set-SaleAppHost.ps1 not found; skipping.'
} elseif ($DryRun) {
  Write-Host "  [DryRun] Would run: $hostScript -Apply"
} else {
  & $hostScript -Apply
}

# ── Step 3: Directory Layout & Secret Bootstrap ────────────────
Write-Step 'Step 3/7: Preparing directories and secrets (never printed)'
if ($DryRun) {
  Write-Host "  [DryRun] Would ensure directories: $configDir, $logsDir, $appDir"
  Write-Host "  [DryRun] Would ensure secret env file: $envFile"
  if ($Mode -ne 'split-frontend') {
    Write-Host "  [DryRun] Would ensure migrator env file: $migratorEnvFile"
  }
} else {
  foreach ($d in @($configDir, $logsDir, $appDir)) {
    if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
  }
  $needsEnv = (-not (Test-Path $envFile)) -or $ForceRegenerateSecrets
  if ($needsEnv) {
    $jwtSecret = New-RandomSecret 48
    $gatewaySecret = New-HexSecret 32
    $apiPepper = New-HexSecret 32
    $httpPort = if ($Environment -eq 'uat') { 8091 } else { 80 }
    $httpsPort = if ($Environment -eq 'uat') { 8444 } else { 443 }
    $origins = @("https://$AppDomain")
    if ($httpsPort -ne 443) { $origins = @("https://${AppDomain}:$httpsPort") }
    if ($PublicDomain) { $origins += "https://$PublicDomain" }
    $corsOrigin = ($origins | Select-Object -Unique) -join ','
    $dbUser = if ($Environment -eq 'uat') { 'wf_r740_uat_app_v2' } else { 'wf_r740_prod_app' }
    $envLines = @(
      "# Auto-generated by Install-SaleApp-v3.5.ps1 — KEEP PRIVATE, NEVER COMMIT",
      "SALEAPP_STACK=$Environment",
      "APP_DOMAIN=$AppDomain",
      "HTTP_PORT=$httpPort",
      "HTTPS_PORT=$httpsPort",
      "CORS_ORIGIN=$corsOrigin",
      "VITE_API_BASE_URL=/api",
      "TZ=Asia/Bangkok",
      "ONPREM_TARGET_KIND=$(if ($Environment -eq 'uat') { 'uat' } else { 'production' })",
      "ONPREM_DB_SERVER=$SqlServer",
      "ONPREM_DB_PORT=$SqlPort",
      "ONPREM_DB_INSTANCE=",
      "ONPREM_DB_NAME=$DbName",
      "ONPREM_EXPECTED_SERVERNAME=$ExpectedServerName",
      "ONPREM_PRODUCT_VERSION_PREFIX=10.50.",
      "ONPREM_DB_USER=$dbUser",
      "ONPREM_DB_PASSWORD=CHANGE_ME_SET_SQL_APP_PASSWORD",
      "ONPREM_DB_ENCRYPT=true",
      "ONPREM_DB_LEGACY_TLS=true",
      "JWT_SECRET=$jwtSecret",
      "JWT_EXPIRES_IN=8h",
      "INTERNAL_GATEWAY_SECRET=$gatewaySecret",
      "INTERNAL_API_BROWSER_ONLY=true",
      "DISABLE_BEARER_AUTH=true",
      "LOGIN_RATE_LIMIT_MAX=30",
      "EXTERNAL_API_ENABLED=$(if ($Environment -eq 'uat') { 'true' } else { 'false' })",
      "EXTERNAL_API_KEY_PEPPER=$apiPepper",
      "DISABLE_BACKGROUND_WORKERS=false"
    )
    if ($Mode -eq 'split-backend') {
      $envLines += "BACKEND_BIND_IP=$BackendBindIp"
      $envLines += "BACKEND_PORT=$BackendPort"
    }
    if ($Mode -eq 'split-frontend') {
      $envLines += "BACKEND_UPSTREAM_URL=$BackendUpstreamUrl"
    }
    [IO.File]::WriteAllLines($envFile, $envLines, (New-Object Text.UTF8Encoding $false))
    Write-Host "  Generated fresh env template with random secrets at $envFile" -ForegroundColor Yellow
    Write-Host '  ACTION REQUIRED: Fill ONPREM_DB_PASSWORD in .env (and migrator password in .env.migrator.local) before starting live traffic.' -ForegroundColor Yellow
  } else {
    Write-Host "  Existing .env preserved: $envFile"
  }
  if ($Mode -ne 'split-frontend' -and (-not (Test-Path $migratorEnvFile) -or $ForceRegenerateSecrets)) {
    $migUser = if ($Environment -eq 'uat') { 'wf_r740_uat_migrator_v2' } else { 'wf_r740_prod_migrator' }
    $migLines = @(
      "# Auto-generated migrator credentials — KEEP PRIVATE, NEVER COMMIT",
      "ONPREM_MIGRATOR_USER=$migUser",
      "ONPREM_MIGRATOR_PASSWORD=CHANGE_ME_SET_SQL_MIGRATOR_PASSWORD"
    )
    [IO.File]::WriteAllLines($migratorEnvFile, $migLines, (New-Object Text.UTF8Encoding $false))
    Write-Host "  Generated migrator env template at $migratorEnvFile" -ForegroundColor Yellow
  }
}

# ── Step 4: Compose Arguments & Build ──────────────────────────
Write-Step 'Step 4/7: Building Docker images'
$wslRepo = ConvertTo-WslPath $repoRoot
$wslEnv = ConvertTo-WslPath $envFile
$wslMigEnv = ConvertTo-WslPath $migratorEnvFile
$composeFiles = @('-f', "$wslRepo/docker-compose.yml")
if ($Mode -eq 'split-backend') {
  $composeFiles += @('-f', "$wslRepo/docs/deploy/r740/compose.split-backend.yml")
} elseif ($Mode -eq 'split-frontend') {
  $composeFiles = @('-f', "$wslRepo/docs/deploy/r740/compose.split-frontend.yml")
}
$services = switch ($Mode) {
  'single'         { @('backend', 'frontend', 'caddy') }
  'split-backend'  { @('backend') }
  'split-frontend' { @('frontend', 'caddy') }
}

if ($DryRun) {
  Write-Host ("  [DryRun] docker compose -p $composeProject --env-file $wslEnv " + ($composeFiles -join ' ') + ' build ' + ($services -join ' '))
} else {
  $envContent = Get-Content -Raw $envFile
  if ($envContent -match 'CHANGE_ME_SET_SQL_APP_PASSWORD' -and $Mode -ne 'split-frontend') {
    throw "ERROR: Set ONPREM_DB_PASSWORD in $envFile first, then re-run this installer."
  }
  $buildArgs = @('compose', '-p', $composeProject, '--env-file', $wslEnv) + $composeFiles + @('build') + $services
  & $wslExe -d $Distro -u root --exec docker @buildArgs
  if ($LASTEXITCODE -ne 0) { throw 'ERROR: Docker image build failed.' }
}

# ── Step 5: Database Migrations ────────────────────────────────
Write-Step 'Step 5/7: Running database migration plan and apply'
if ($Mode -eq 'split-frontend' -or $SkipMigrations) {
  Write-Host "  Skipped (Mode=$Mode, SkipMigrations=$SkipMigrations)."
} elseif ($DryRun) {
  Write-Host "  [DryRun] Would run: SALEAPP_MIGRATOR_ENV_FILE=$wslMigEnv docker compose -p $composeProject --profile migrate run --rm migrate --plan"
  Write-Host "  [DryRun] Would run: SALEAPP_MIGRATOR_ENV_FILE=$wslMigEnv docker compose -p $composeProject --profile migrate run --rm migrate --apply"
} else {
  $migContent = Get-Content -Raw $migratorEnvFile
  if ($migContent -match 'CHANGE_ME_SET_SQL_MIGRATOR_PASSWORD') {
    throw "ERROR: Set ONPREM_MIGRATOR_PASSWORD in $migratorEnvFile first, then re-run this installer."
  }
  $planArgs = @('compose', '-p', $composeProject, '--env-file', $wslEnv, '--profile', 'migrate') + $composeFiles + @('run', '--rm', 'migrate', '--plan')
  & $wslExe -d $Distro -u root --exec env "SALEAPP_MIGRATOR_ENV_FILE=$wslMigEnv" docker @planArgs
  if ($LASTEXITCODE -ne 0) { throw 'ERROR: Migration plan failed.' }
  $applyArgs = @('compose', '-p', $composeProject, '--env-file', $wslEnv, '--profile', 'migrate') + $composeFiles + @('run', '--rm', 'migrate')
  & $wslExe -d $Distro -u root --exec env "SALEAPP_MIGRATOR_ENV_FILE=$wslMigEnv" docker @applyArgs
  if ($LASTEXITCODE -ne 0) { throw 'ERROR: Migration apply failed.' }
}

# ── Step 6: Start Stack & Scheduled Tasks ──────────────────────
Write-Step 'Step 6/7: Starting Docker stack and registering scheduled tasks'
if ($DryRun) {
  Write-Host ("  [DryRun] docker compose -p $composeProject --env-file $wslEnv " + ($composeFiles -join ' ') + ' up -d ' + ($services -join ' '))
  if (-not $SkipScheduledTasks -and $Mode -ne 'split-frontend') {
    Write-Host '  [DryRun] Would register nightly backup and weekly retention tasks.'
  }
} else {
  $upArgs = @('compose', '-p', $composeProject, '--env-file', $wslEnv) + $composeFiles + @('up', '-d') + $services
  & $wslExe -d $Distro -u root --exec docker @upArgs
  if ($LASTEXITCODE -ne 0) { throw 'ERROR: docker compose up failed.' }
  if (-not $SkipScheduledTasks -and $Mode -ne 'split-frontend') {
    foreach ($tScript in @('host\Set-NightlyBackupTask.ps1', 'host\Set-WeeklyBackupRetentionTask.ps1')) {
      $full = Join-Path $scriptDir $tScript
      if (Test-Path $full) { & $full }
    }
  }
}

# ── Step 7: Health Probe ───────────────────────────────────────
Write-Step 'Step 7/7: Verifying /api/health'
$healthUrl = if ($Mode -eq 'split-backend') {
  "http://${BackendBindIp}:${BackendPort}/api/health"
} else {
  $port = if ($Environment -eq 'uat') { 8444 } else { 443 }
  "https://${AppDomain}" + $(if ($port -eq 443) { '' } else { ":$port" }) + '/api/health'
}

if ($DryRun) {
  Write-Host "  [DryRun] Would probe: $healthUrl"
  Write-Host ''
  Write-Host 'DryRun complete — no system or database changes were made.' -ForegroundColor Green
  exit 0
}

$ok = $false
for ($i = 1; $i -le 12; $i++) {
  $code = & curl.exe -k -s -o NUL -w '%{http_code}' --max-time 10 $healthUrl
  if ($code -eq '200') { $ok = $true; break }
  Start-Sleep -Seconds 5
}
if (-not $ok) {
  throw "ERROR: Health check did not return HTTP 200 at $healthUrl"
}

Write-Host ''
Write-Host "SUCCESS: WorldFert Sale-App v3.5.0 ($Mode / $Environment) is UP at $healthUrl (HTTP 200)." -ForegroundColor Green
exit 0
