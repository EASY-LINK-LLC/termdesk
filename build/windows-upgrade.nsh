; Reuse the original install location, service and opt-in uninstall rules.
!include "${BUILD_RESOURCES_DIR}/installer.nsh"

!if "${APP_GUID}" != "8c9b31e1-1fc1-5f35-a430-0ec8d66e3f59"
  !error "TermDesk upgrade identity changed"
!endif
!ifdef ONE_CLICK
  !error "TermDesk requires the assisted installer"
!endif
!ifndef INSTALL_MODE_PER_ALL_USERS
  !error "The protected TermDesk service requires a per-machine install"
!endif
!ifdef DELETE_APP_DATA_ON_UNINSTALL
  !error "TermDesk must preserve personal data by default"
!endif

; The default process check matches every path starting with the install
; directory, including our background service. Only wait for desktop apps.
!macro customCheckAppRunning
  checkDesktop:
    nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCmp $0 0 closeDesktop
    !ifndef BUILD_UNINSTALLER
      nsProcess::_FindProcess "TermDeskWails.exe"
      Pop $0
      StrCmp $0 0 closeDesktop
    !endif
    Goto desktopClosed
  closeDesktop:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请先保存工作并退出 TermDesk 及旧预览程序，然后重试。" /SD IDCANCEL IDRETRY checkDesktop
    SetErrorLevel 2
    Quit
  desktopClosed:
!macroend

!ifndef BUILD_UNINSTALLER
  !define PREVIEW_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TermDeskWails"
  !define PREVIEW_DIR "$PROGRAMFILES64\TermDesk Wails"

  ; This runs only after the new application and service have installed.
  ; Never run a registry-supplied command line or touch the preview profile.
  !macro customHeader
    Function .onInstSuccess
      SetRegView 64
      ReadRegStr $0 HKLM "${PREVIEW_KEY}" "InstallLocation"
      StrCmp $0 "${PREVIEW_DIR}" 0 done
      ReadRegStr $0 HKLM "${PREVIEW_KEY}" "DisplayName"
      StrCmp $0 "TermDesk Wails" 0 done
      IfFileExists "${PREVIEW_DIR}\Uninstall.exe" 0 failed
      !insertmacro checkPreviewPath "${PREVIEW_DIR}"
      !insertmacro checkPreviewPath "${PREVIEW_DIR}\Uninstall.exe"
      !insertmacro checkPreviewPath "${PREVIEW_DIR}\resources"
      !insertmacro checkPreviewPath "${PREVIEW_DIR}\resources\fido2"
      !insertmacro checkPreviewPath "${PREVIEW_DIR}\resources\fido2\termdesk-yubikey.exe"
      nsProcess::_FindProcess "TermDeskWails.exe"
      Pop $0
      StrCmp $0 0 failed
      ClearErrors
      ExecWait '"${PREVIEW_DIR}\Uninstall.exe" /S _?=${PREVIEW_DIR}' $0
      IfErrors failed
      StrCmp $0 0 0 failed
      IfFileExists "${PREVIEW_DIR}\TermDeskWails.exe" failed
      Delete "${PREVIEW_DIR}\Uninstall.exe"
      RMDir "${PREVIEW_DIR}"
      Goto done
    failed:
      MessageBox MB_ICONEXCLAMATION|MB_OK "TermDesk 已安装，未能移除旧预览程序。请退出旧预览程序后重新运行安装包。" /SD IDOK
    done:
    FunctionEnd
  !macroend

  !macro checkPreviewPath path
    System::Call 'kernel32::GetFileAttributesW(w "${path}") i.r0'
    IntOp $0 $0 & 0x400
    IntCmp $0 0 0 failed failed
  !macroend
!endif
