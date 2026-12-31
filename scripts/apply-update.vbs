' apply-update.vbs -- hidden launcher for apply-update.ps1 (ASCII only)
' Usage: wscript.exe //B //Nologo <vbs> <ps1> [args...]
' Quotes in arguments are doubled; backslash escaping is invalid in VBScript.
Set a = WScript.Arguments
If a.Count < 1 Then WScript.Quit 1
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & Q(a(0))
For i = 1 To a.Count - 1
  cmd = cmd & " " & Q(a(i))
Next
CreateObject("WScript.Shell").Run cmd, 0, False
WScript.Quit 0

Function Q(s)
  Q = Chr(34) & Replace(CStr(s), Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function
