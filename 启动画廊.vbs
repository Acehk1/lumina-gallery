Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = fso.BuildPath(appDir, "node_modules\electron\dist\electron.exe")
If Not fso.FileExists(electronExe) Then
  MsgBox "未找到 Electron 运行时，请先在项目目录执行 npm install。", vbExclamation, "Lumina Gallery"
  WScript.Quit 1
End If
shell.CurrentDirectory = appDir
shell.Run """" & electronExe & """ """ & appDir & """", 0, False
