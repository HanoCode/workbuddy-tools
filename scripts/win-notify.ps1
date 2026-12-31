# win-notify.ps1 —— Windows 启动反馈：托盘气泡即时提示 + 轮询 /api/status 就绪结果（零第三方依赖）
param(
  [string]$Icon = '',
  [int]$Port = 47832,
  [int]$TimeoutSec = 90
)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.ShowInTaskbar = $false
$form.Opacity = 0
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.WindowState = [System.Windows.Forms.FormWindowState]::Minimized

$ni = New-Object System.Windows.Forms.NotifyIcon
try {
  if ($Icon -and (Test-Path -LiteralPath $Icon)) {
    $ni.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon((Resolve-Path -LiteralPath $Icon).Path)
  }
} catch {}
if (-not $ni.Icon) { $ni.Icon = [System.Drawing.SystemIcons]::Application }
$ni.Visible = $true
$ni.Text = 'WorkBuddy Tools'

function Show-Balloon([string]$Text, [int]$Ms = 5000, [System.Windows.Forms.ToolTipIcon]$Level = [System.Windows.Forms.ToolTipIcon]::Info) {
  try { $ni.ShowBalloonTip($Ms, 'WorkBuddy Tools', $Text, $Level) } catch {}
}

Show-Balloon '正在启动守护进程并注入面板…' 4000

$wc = New-Object System.Net.WebClient
$wc.Proxy = $null
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$ready = $false
while ((Get-Date) -lt $deadline) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 400
  try {
    $raw = $wc.DownloadString("http://127.0.0.1:$Port/api/status")
    if ($raw -match '"injected"\s*:\s*true') { $ready = $true; break }
  } catch {}
}
if ($ready) {
  Show-Balloon '面板已注入 · 见 WorkBuddy 右下角机器人按钮' 6000
} else {
  Show-Balloon "启动超时或面板未注入 · 排障见 http://127.0.0.1:$Port/console" 8000 ([System.Windows.Forms.ToolTipIcon]::Warning)
}
# 留足气泡展示时间并持续泵消息，避免进程退出导致气泡立即消失
$end = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $end) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 200
}
$ni.Visible = $false
$ni.Dispose()
$form.Close()
