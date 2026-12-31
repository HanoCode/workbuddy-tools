# apply-update.ps1 —— WorkBuddy Tools 独立更新执行器（Windows）。
# 由 daemon 在下载并 SHA-256 校验完安装包后启动（经 apply-update.vbs 隐藏窗口）；daemon 随后退出。
# 职责：等旧 daemon 退出 → 停 watchdog → 解压校验版本 → 备份旧目录 → 替换 → 启动 → 轮询确认；
#       失败：回滚旧目录并重启旧版本，结果写入 <data>\updates\release\last-apply.json。
param(
  [Parameter(Mandatory=$true)][string]$Archive,
  [Parameter(Mandatory=$true)][string]$Target,
  [Parameter(Mandatory=$true)][string]$Version,
  [Parameter(Mandatory=$true)][string]$From,
  [Parameter(Mandatory=$true)][string]$Data,
  [int]$Port = 47832,
  [string]$Node = ''
)
$ErrorActionPreference = 'Stop'
$releaseDir = Join-Path $Data 'updates\release'
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
$logFile = Join-Path $releaseDir 'apply.log'
$resultFile = Join-Path $releaseDir 'last-apply.json'
$script:work = ''
$script:backup = ''
$script:installed = $false
$script:wdWas = $false

function Log($msg) {
  $line = '[apply] ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') + ' ' + $msg
  try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch {}
}
function Esc($s) {
  if ($null -eq $s) { return '' }
  return (([string]$s) -replace '\\', '\\' -replace '"', '\"' -replace "[`r`n]", ' ')
}
function Write-Result($ok, $err) {
  $b = 'false'; if ($ok) { $b = 'true' }
  $ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $json = '{"ok":' + $b + ',"from":"' + (Esc $From) + '","to":"' + (Esc $Version) + '","at":' + $ms + ',"error":"' + (Esc $err) + '"}' + "`n"
  try { [System.IO.File]::WriteAllText($resultFile, $json, (New-Object System.Text.UTF8Encoding($false))) } catch {}
}
function Safe-Target($p) {
  return ($p -and $p -ne '\' -and $p -ne '/' -and $p -ne '.' -and $p -ne '..')
}
function Start-New {
  $cmd = Join-Path $Target 'Start-WorkBuddy-Tools.cmd'
  if (-not (Test-Path $cmd)) { $cmd = Join-Path $Target 'scripts\Start-WorkBuddy-Tools.cmd' }
  if (-not (Test-Path $cmd)) { return }
  $env:WD_DATA_DIR = $Data
  $env:WBSWITCH_PORT = "$Port"
  try { Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', ('"' + $cmd + '"') -WorkingDirectory $Target -WindowStyle Hidden } catch {}
}
function Restart-Watchdog {
  if (-not $script:wdWas) { return }
  $nb = $Node
  if (-not $nb -or -not (Test-Path $nb)) {
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c) { $nb = $c.Source }
  }
  $ctl = Join-Path $Target 'bin\wdctl.js'
  if (-not $nb -or -not (Test-Path $ctl)) { return }
  $env:WD_DATA_DIR = $Data
  $env:WBSWITCH_PORT = "$Port"
  try { Start-Process -FilePath $nb -ArgumentList @($ctl, 'watchdog', 'start') -WindowStyle Hidden } catch {}
}
function Rollback {
  if ($script:installed -and $script:backup -and (Test-Path $script:backup) -and (Safe-Target $Target)) {
    Remove-Item -Recurse -Force -Path $Target -ErrorAction SilentlyContinue
    try { Move-Item -Path $script:backup -Destination $Target -Force } catch { Log ('回滚移动失败: ' + $_.Exception.Message) }
    $script:backup = ''
    $script:installed = $false
  }
  Start-New
  Restart-Watchdog
}
function Fail($msg) {
  Log ('FAILED: ' + $msg)
  Write-Result $false $msg
  Rollback
  if ($script:work -and (Test-Path $script:work)) { Remove-Item -Recurse -Force $script:work -ErrorAction SilentlyContinue }
  exit 1
}

Log ("start from=$From to=$Version target=$Target archive=$Archive port=$Port")

# ---- 1) 停 watchdog ----
$wdPidFile = Join-Path $Data 'watchdog.pid'
if (Test-Path $wdPidFile) {
  $wp = 0
  try { $wp = [int]((Get-Content $wdPidFile -Raw).Trim()) } catch {}
  if ($wp -and (Get-Process -Id $wp -ErrorAction SilentlyContinue)) {
    $script:wdWas = $true
    Log "停止 watchdog pid=$wp"
    try { Set-Content -Path (Join-Path $Data 'watchdog.stop') -Value ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) -Encoding ASCII } catch {}
    Stop-Process -Id $wp -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
    Remove-Item (Join-Path $Data 'watchdog.stop') -Force -ErrorAction SilentlyContinue
  }
}

# ---- 2) 等旧 daemon 退出（最多 25s，超时强杀）----
$lock = Join-Path $Data 'daemon.lock'
function Get-LockPid {
  if (Test-Path $lock) {
    try { return [int]((Get-Content $lock -Raw).Trim()) } catch { return 0 }
  }
  return 0
}
$i = 0
while ($i -lt 25) {
  $p = Get-LockPid
  if (-not $p) { break }
  if (-not (Get-Process -Id $p -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Seconds 1
  $i++
}
$p = Get-LockPid
if ($p -and (Get-Process -Id $p -ErrorAction SilentlyContinue)) {
  Log "旧 daemon 未在 25s 内退出，强杀 pid=$p"
  Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}
Remove-Item $lock -Force -ErrorAction SilentlyContinue
Log '旧 daemon 已停止'

# ---- 3) 解压并校验版本 ----
if (-not (Test-Path $Archive)) { Fail '安装包不存在' }
$script:work = Join-Path $env:TEMP ('wb-update-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $script:work | Out-Null
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($Archive, $script:work)
} catch { Fail ('解压安装包失败: ' + $_.Exception.Message) }
$pkg = Get-ChildItem -Path $script:work -Recurse -Filter 'package.json' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch 'node_modules' } | Select-Object -First 1
if (-not $pkg) { Fail '压缩包内未找到 package.json' }
$srcDir = $pkg.Directory.FullName
$newVer = ''
try { $newVer = [string]((Get-Content $pkg.FullName -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch {}
if ($newVer -ne $Version) { Fail ("新包版本($newVer)与目标版本($Version)不一致") }
Log "安装包校验通过: 版本 v$newVer"

# ---- 4) 备份并替换 ----
if (-not (Safe-Target $Target)) { Fail '目标路径非法' }
if (-not (Test-Path $Target)) { Fail "目标目录不存在: $Target" }
$backup = $Target + '.wd-update-backup'
if (Test-Path $backup) { Remove-Item -Recurse -Force $backup -ErrorAction SilentlyContinue }
try { Move-Item -Path $Target -Destination $backup -Force } catch { Fail ('备份旧目录失败: ' + $_.Exception.Message) }
$script:backup = $backup
try { Copy-Item -Path $srcDir -Destination $Target -Recurse -Force } catch { Fail ('写入新目录失败: ' + $_.Exception.Message) }
$script:installed = $true
Log "已替换到新版本目录: $Target"

# ---- 5) 启动并轮询确认 ----
Start-New
$ok = $false
for ($i = 0; $i -lt 40; $i++) {
  try {
    $r = Invoke-RestMethod -Uri ("http://127.0.0.1:$Port/api/status") -TimeoutSec 2
    if ([string]$r.version -eq $Version) { $ok = $true; break }
  } catch {}
  Start-Sleep -Seconds 1
}
if (-not $ok) { Fail ("新版本 v$Version 未在 40s 内就绪（端口 $Port）") }
Remove-Item -Recurse -Force $backup -ErrorAction SilentlyContinue
$script:backup = ''
$script:installed = $false
Restart-Watchdog
Write-Result $true ''
if ($script:work -and (Test-Path $script:work)) { Remove-Item -Recurse -Force $script:work -ErrorAction SilentlyContinue }
Log "更新成功: v$From → v$Version"
exit 0
