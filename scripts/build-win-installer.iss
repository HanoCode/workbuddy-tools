; WorkBuddy Tools Windows installer (Inno Setup 6, ASCII only)
; Placeholders replaced by sbin/pack.sh: {{VERSION}} {{STAGE}} {{OUT}} {{ICON}}
#define MyAppName "WorkBuddy Tools"
#define MyAppVersion "{{VERSION}}"
#define MyAppPublisher "HanoCode"

[Setup]
AppId={{8F1B4E5A-7C2D-4F31-9B0A-6E4D2C1A9F30}}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\WorkBuddy Tools
DefaultGroupName=WorkBuddy Tools
AllowNoIcons=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={{OUT}}
OutputBaseFilename=WorkBuddy-Tools-{{VERSION}}-win64-setup
SetupIconFile={{ICON}}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\app-icon.ico

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"

[Files]
Source: "{{STAGE}}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\WorkBuddy Tools"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Start-WorkBuddy-Tools.vbs"""; IconFilename: "{app}\app-icon.ico"; Comment: "Start daemon and inject panel"
Name: "{group}\Uninstall WorkBuddy Tools"; Filename: "{uninstallexe}"; IconFilename: "{app}\app-icon.ico"
Name: "{userdesktop}\WorkBuddy Tools"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\Start-WorkBuddy-Tools.vbs"""; IconFilename: "{app}\app-icon.ico"; Tasks: desktopicon

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\Start-WorkBuddy-Tools.vbs"""; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{cmd}"; Parameters: "/c ""{app}\Stop-WorkBuddy-Tools.cmd"""; Flags: runhidden
