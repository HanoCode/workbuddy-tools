' Start-WorkBuddy-Tools-Hidden.vbs -- silent launcher for WorkBuddy Tools (ASCII only)
' Usage: wscript.exe //B //Nologo <vbs> [rootDir] [nodeBin] [action] [wdctl args...]
' action defaults to "start"; no console window; single-instance lock in bin/wdctl.js.
Option Explicit
Dim fso, sh, a, root, nodeBin, act, extra, i, candidate, versions, d, cmd, rc
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
Set a = WScript.Arguments

' VBScript does NOT short-circuit And/Or: always check a.Count before indexing a(i).
root = ""
If a.Count >= 1 Then
  If Len(a(0)) > 0 Then root = a(0)
End If
If root = "" Then
  root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
  If Not fso.FileExists(fso.BuildPath(root, "bin\wdctl.js")) Then
    root = fso.GetParentFolderName(WScript.ScriptFullName)
  End If
End If

nodeBin = ""
If a.Count >= 2 Then nodeBin = a(1)
act = "start"
If a.Count >= 3 Then
  If Len(a(2)) > 0 Then act = a(2)
End If
extra = ""
For i = 3 To a.Count - 1
  extra = extra & " " & Q(a(i))
Next

If nodeBin = "" Or nodeBin = "node" Then
  candidate = fso.BuildPath(root, "runtime\node\node.exe")
  If fso.FileExists(candidate) Then
    nodeBin = candidate
  Else
    Set versions = Nothing
    On Error Resume Next
    Set versions = fso.GetFolder(sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.workbuddy\binaries\node\versions")
    On Error GoTo 0
    If Not versions Is Nothing Then
      For Each d In versions.SubFolders
        candidate = fso.BuildPath(d.Path, "node.exe")
        If fso.FileExists(candidate) And nodeBin = "" Then nodeBin = candidate
      Next
    End If
    If nodeBin = "" Then nodeBin = "node"
  End If
End If

cmd = Q(nodeBin) & " " & Q(fso.BuildPath(root, "bin\wdctl.js")) & " " & Q(act) & extra
rc = sh.Run(cmd, 0, True)
WScript.Quit rc

Function Q(s)
  Q = Chr(34) & Replace(CStr(s), Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function
