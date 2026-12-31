' apply-update.vbs -- hidden launcher for apply-update.ps1 (ASCII only)
' Usage: wscript.exe //B //Nologo <vbs> <resultFile> <from> <to> <ps1> [args...]
' Quotes in arguments are doubled; backslash escaping is invalid in VBScript.
Set a = WScript.Arguments
If a.Count < 4 Then WScript.Quit 1
resultFile = a(0)
fromVer = a(1)
toVer = a(2)
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & Q(a(3))
For i = 4 To a.Count - 1
  cmd = cmd & " " & Q(a(i))
Next
' Wait synchronously for PowerShell: on non-zero exit write result so UI won't hang in "restarting"
rc = CreateObject("WScript.Shell").Run(cmd, 0, True)
If rc <> 0 Then
  overwrite = True
  On Error Resume Next
  Set fso = CreateObject("Scripting.FileSystemObject")
  If fso.FileExists(resultFile) Then
    Set tf = fso.OpenTextFile(resultFile, 1, False)
    existing = tf.ReadAll
    tf.Close
    If InStr(existing, """to"":""" & J(toVer) & """") > 0 And InStr(existing, """status"":""running""") = 0 Then overwrite = False
  End If
  If overwrite Then
    ts = CLng((Now() - DateSerial(1970, 1, 1)) * 86400000)
    json = "{""ok"":false,""status"":""failed"",""from"":""" & J(fromVer) & """,""to"":""" & J(toVer) & """,""at"":" & ts & ",""error"":""PowerShell exited with code " & rc & """}" & vbCrLf
    Set f = fso.CreateTextFile(resultFile, True, False)
    If Err.Number = 0 Then
      f.Write json
      f.Close
    End If
  End If
End If
WScript.Quit rc

Function Q(s)
  Q = Chr(34) & Replace(CStr(s), Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function

Function J(s)
  J = Replace(Replace(CStr(s), Chr(92), Chr(92) & Chr(92)), Chr(34), Chr(92) & Chr(34))
End Function
