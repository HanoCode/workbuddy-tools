' autostart-watchdog.vbs -- hidden watchdog launcher for schtasks ONLOGON (ASCII only)
' Usage: wscript.exe //B //Nologo <vbs> "<envfile>"
' envfile is UTF-16LE: line 1 = node.exe path, line 2 = watchdog.js path, rest = KEY=VALUE.
' Environment file keeps the schtasks /TR command under the 262-char limit.
' Injects env vars into this process and spawns node directly (window style 0); no cmd.exe layer.
Option Explicit
Dim a, fso, sh, env, f, line, eq, nodeBin, watchdog, cmd
Set a = WScript.Arguments
If a.Count < 1 Then WScript.Quit 1
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FileExists(a(0)) Then WScript.Quit 2
Set sh = CreateObject("WScript.Shell")
Set env = sh.Environment("PROCESS")
nodeBin = ""
watchdog = ""
Set f = fso.OpenTextFile(a(0), 1, False, -1)
Do Until f.AtEndOfStream
  line = f.ReadLine
  If Len(nodeBin) = 0 Then
    nodeBin = line
  ElseIf Len(watchdog) = 0 Then
    watchdog = line
  Else
    eq = InStr(line, "=")
    If eq > 1 Then env(Mid(line, 1, eq - 1)) = Mid(line, eq + 1)
  End If
Loop
f.Close
If Len(nodeBin) = 0 Or Len(watchdog) = 0 Then WScript.Quit 3
cmd = Q(nodeBin) & " " & Q(watchdog)
sh.Run cmd, 0, False
WScript.Quit 0

Function Q(s)
  Q = Chr(34) & Replace(CStr(s), Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function
