Option Explicit

Dim shell, fso, scriptsDir, rootDir, nodePath, folder, candidate, hintFile, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptsDir)
nodePath = ""

For Each folder In Split(shell.Environment("PROCESS")("PATH"), ";")
  folder = Replace(shell.ExpandEnvironmentStrings(folder), Chr(34), "")
  If Len(folder) > 0 Then
    candidate = fso.BuildPath(folder, "node.exe")
    If fso.FileExists(candidate) Then
      nodePath = candidate
      Exit For
    End If
  End If
Next

If Len(nodePath) = 0 Then
  hintFile = fso.BuildPath(rootDir, "node-path.txt")
  If fso.FileExists(hintFile) Then
    With fso.OpenTextFile(hintFile, 1)
      nodePath = Trim(.ReadAll)
      .Close
    End With
  End If
End If

If Not fso.FileExists(nodePath) Then
  MsgBox "Node.js (>= 22) was not found. Install Node.js or run scripts\setup.ps1 first.", 48, "Stremio SyncSubs"
  WScript.Quit 1
End If

shell.CurrentDirectory = rootDir
command = Chr(34) & nodePath & Chr(34) & " " & Chr(34) & fso.BuildPath(rootDir, "src\companion.mjs") & Chr(34) & " --launch"
shell.Run command, 0, False
