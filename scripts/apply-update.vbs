' apply-update.vbs —— 隐藏窗口启动 apply-update.ps1（参数原样转发，避免更新时弹出控制台窗口）
Set a = WScript.Arguments
If a.Count < 1 Then WScript.Quit 1
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & a(0) & """"
For i = 1 To a.Count - 1
  cmd = cmd & " """ & Replace(a(i), """", "\""") & """"
Next
CreateObject("WScript.Shell").Run cmd, 0, False
