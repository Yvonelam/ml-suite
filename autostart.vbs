' ML Suite - autostart entry point (no visible window).
' Installed into the Startup folder by the "enable autostart" bat; removed by the "disable" bat.
' It only starts the watchdog; the watchdog is what launches/monitors the real service.
' NOTE: keep this file pure ASCII - Windows Script Host reads it as ANSI, not UTF-8.
'
' NODE PATH: WorkBuddy ships its own node under
'   %USERPROFILE%\.workbuddy\binaries\node\versions\<version>-<build>\node.exe
' and that folder is RENAMED + DELETED on every WorkBuddy upgrade
' (22.22.2-6 -> .22.22.2-6.deleting.123456). Never hardcode a version here:
' on 2026-12-08 a hardcoded 22.22.2-6 made the watchdog spawn-fail with ENOENT,
' i.e. the service was unsupervised without anyone noticing.
' So: scan the versions folder, skip "." leftovers, take the NEWEST one that exists.
Option Explicit

Dim fso, sh, root, nodeExe, versionsDir, sub, nm, cand, bestName

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

root = "E:\ML-suite"
nodeExe = ""
bestName = ""

' 1) managed node runtime: newest version folder that actually contains node.exe
versionsDir = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.workbuddy\binaries\node\versions"
If fso.FolderExists(versionsDir) Then
  For Each sub In fso.GetFolder(versionsDir).SubFolders
    nm = sub.Name
    ' "." prefix = leftover being deleted during an upgrade, never trust it
    If Left(nm, 1) <> "." Then
      cand = sub.Path & "\node.exe"
      If fso.FileExists(cand) Then
        If bestName = "" Then
          bestName = nm
          nodeExe = cand
        ElseIf Newer(nm, bestName) Then
          bestName = nm
          nodeExe = cand
        End If
      End If
    End If
  Next
End If

' 2) system node
If nodeExe = "" Then
  If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
    nodeExe = "C:\Program Files\nodejs\node.exe"
  End If
End If

' 3) last resort: whatever "node" resolves to on PATH
If nodeExe = "" Then nodeExe = "node"

If Not fso.FileExists(root & "\autostart-watchdog.js") Then
  WScript.Quit 0
End If

sh.CurrentDirectory = root
' 0 = hidden window, False = do not wait
sh.Run """" & nodeExe & """ """ & root & "\autostart-watchdog.js""", 0, False

' Also keep the GitHub auto-sync running: the remote AI can only read GitHub,
' so local commits must be pushed without anyone remembering to do it.
' It exits immediately on its own if an instance is already running.
' .sync-off is written by the "disable auto-sync" bat; respect it and stay off.
If fso.FileExists(root & "\git-autosync.js") Then
  If Not fso.FileExists(root & ".sync-off") Then
    sh.Run """" & nodeExe & """ """ & root & "\git-autosync.js""", 0, False
  End If
End If

' "22.23.4-6" -> array(22, 23, 4); unparsable -> (-1,-1,-1) so it sorts last
Function VerKey(name)
  Dim p, a, i, k(2)
  p = name
  i = InStr(p, "-")
  If i > 0 Then p = Left(p, i - 1)
  a = Split(p, ".")
  For i = 0 To 2
    k(i) = -1
    If i <= UBound(a) Then
      If IsNumeric(a(i)) Then k(i) = CLng(a(i))
    End If
  Next
  VerKey = k
End Function

Function Newer(a, b)
  Dim ka, kb, i
  ka = VerKey(a)
  kb = VerKey(b)
  For i = 0 To 2
    If ka(i) <> kb(i) Then
      Newer = (ka(i) > kb(i))
      Exit Function
    End If
  Next
  Newer = False
End Function
