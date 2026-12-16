; Standalone Wails preview. Never target the Electron installation or its service.
Unicode true
!include "LogicLib.nsh"
!include "x64.nsh"
!define APP "TermDesk Wails"
!define SERVICE "resources\fido2\termdesk-yubikey.exe"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TermDeskWails"
Name "${APP}"
OutFile "../../release/wails/preview/TermDesk-Wails-windows-x64-setup.exe"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
SetCompressorDictSize 64
ManifestDPIAware true
Icon "../../build/icon.ico"
UninstallIcon "../../build/icon.ico"
ShowInstDetails show
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

!macro fixedDirectory
  ${IfNot} ${RunningX64}
    Abort "需要 64 位 Windows。"
  ${EndIf}
  SetRegView 64
  SetShellVarContext all
  StrCpy $INSTDIR "$PROGRAMFILES64\${APP}"
!macroend

!macro stopService
  ${If} ${FileExists} "$INSTDIR\${SERVICE}"
    ClearErrors
    StrCpy $0 -1
    ExecWait '"$INSTDIR\${SERVICE}" --uninstall' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      SetErrorLevel 2
      Abort "无法停止 Wails 的 YubiKey 服务。请退出 Wails 版后重试。"
    ${EndIf}
  ${EndIf}
!macroend

Section
  !insertmacro fixedDirectory
  !insertmacro stopService
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File "../../release/wails/preview/windows-x64/TermDeskWails.exe"
  ; No previous private runtime file may survive a service update.
  RMDir /r "$INSTDIR\resources"
  File /r "../../release/wails/preview/windows-x64/resources"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${REGKEY}" "DisplayName" "${APP}"
  WriteRegStr HKLM "${REGKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${REGKEY}" "InstallLocation" "$INSTDIR"
  ClearErrors
  StrCpy $0 -1
  ExecWait '"$INSTDIR\${SERVICE}" --install' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    SetErrorLevel 2
    Abort "无法启动 TermDesk Wails YubiKey 服务，请检查安装与服务权限。"
  ${EndIf}
  CreateShortCut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\TermDeskWails.exe"
  CreateShortCut "$DESKTOP\${APP}.lnk" "$INSTDIR\TermDeskWails.exe"
SectionEnd

Section "Uninstall"
  !insertmacro fixedDirectory
  !insertmacro stopService
  Delete "$SMPROGRAMS\${APP}.lnk"
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$INSTDIR\TermDeskWails.exe"
  RMDir /r "$INSTDIR\resources"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${REGKEY}"
SectionEnd
