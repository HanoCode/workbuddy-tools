; WorkBuddy Tools Windows installer (NSIS 3, ASCII only)
; Placeholders replaced by sbin/pack.sh: {{VERSION}} {{STAGE}} {{OUT}} {{ICON}}
!include "MUI2.nsh"
Unicode true
Name "WorkBuddy Tools {{VERSION}}"
OutFile "{{OUT}}/WorkBuddy-Tools-{{VERSION}}-win64-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\WorkBuddy Tools"
InstallDirRegKey HKCU "Software\HanoCode\WorkBuddy Tools" "Install_Dir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ICON "{{ICON}}"
!define MUI_UNICON "{{ICON}}"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "WorkBuddy Tools (required)" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"
  File /r "{{STAGE}}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\WorkBuddy Tools"
  CreateShortCut "$SMPROGRAMS\WorkBuddy Tools\WorkBuddy Tools.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Start-WorkBuddy-Tools.vbs"' "$INSTDIR\app-icon.ico"
  CreateShortCut "$SMPROGRAMS\WorkBuddy Tools\Uninstall WorkBuddy Tools.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\app-icon.ico"
  WriteRegStr HKCU "Software\HanoCode\WorkBuddy Tools" "Install_Dir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools" "DisplayName" "WorkBuddy Tools"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools" "DisplayIcon" "$INSTDIR\app-icon.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools" "DisplayVersion" "{{VERSION}}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools" "Publisher" "HanoCode"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools" "NoRepair" 1
  IfSilent +2
  Exec '"$SYSDIR\wscript.exe" "$INSTDIR\Start-WorkBuddy-Tools.vbs"'
SectionEnd

Section "Desktop shortcut" SecDesktop
  CreateShortCut "$DESKTOP\WorkBuddy Tools.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Start-WorkBuddy-Tools.vbs"' "$INSTDIR\app-icon.ico"
SectionEnd

Section "Uninstall"
  ExecWait '"$SYSDIR\cmd.exe" /c ""$INSTDIR\Stop-WorkBuddy-Tools.cmd""' $0
  Delete "$SMPROGRAMS\WorkBuddy Tools\WorkBuddy Tools.lnk"
  Delete "$SMPROGRAMS\WorkBuddy Tools\Uninstall WorkBuddy Tools.lnk"
  RMDir "$SMPROGRAMS\WorkBuddy Tools"
  Delete "$DESKTOP\WorkBuddy Tools.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkBuddy Tools"
  DeleteRegKey HKCU "Software\HanoCode\WorkBuddy Tools"
  RMDir /r "$INSTDIR"
SectionEnd
