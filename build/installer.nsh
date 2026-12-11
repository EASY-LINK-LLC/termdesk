; Apply to both the setup and the generated uninstaller.
ManifestDPIAware true
ManifestDPIAwareness "PerMonitorV2,System"

!ifdef BUILD_UNINSTALLER
  !include Sections.nsh
  Var /GLOBAL TermDeskDataOwner
  ; electron-builder adds the native components page when this optional section exists.
  !define MUI_UNCOMPONENTSPAGE_TEXT_TOP "默认保留个人信息和主密码配置。只有勾选下方清理选项，才会删除用户「$TermDeskDataOwner」的主机、凭据、主密码、命令片段及全部设置。"
  !define MUI_UNCOMPONENTSPAGE_TEXT_COMPLIST "卸载选项："

  !macro customUnInit
    ; The built-in flag bypasses the checkbox and uses the elevated account's profile.
    ; Only the explicit interactive option below may remove personal information.
    ClearErrors
    ${GetParameters} $R0
    ${GetOptions} $R0 "--delete-app-data" $R1
    ${IfNot} ${Errors}
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "请在卸载界面勾选“清理个人信息”，不要使用 --delete-app-data 参数。"
      ${EndIf}
      SetErrorLevel 2
      Quit
    ${EndIf}
    Call un.TermDeskRestoreCleanupSelection
  !macroend

  ; Required section, including silent uninstall.
  !macro customUnInstall
    ${IfNot} ${isUpdated}
      ${If} ${UAC_IsInnerInstance}
        ClearErrors
        !insertmacro UAC_AsUser_Call Function un.TermDeskClearCaches 0
        ${If} ${Errors}
          DetailPrint "未能清理发起卸载用户的缓存目录"
        ${EndIf}
      ${Else}
        Call un.TermDeskClearCaches
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customUnInstallSection
    ; /o keeps this section unchecked on every new interactive uninstall.
    ; It executes after the default application uninstall section.
    Section /o "un.清理当前用户个人信息（包含主密码，不可恢复）" TermDeskPersonalDataSection
      ${IfNot} ${Silent}
      ${AndIfNot} ${isUpdated}
        ${If} ${UAC_IsInnerInstance}
          ; An alternate administrator must never become the personal-data owner.
          ClearErrors
          !insertmacro UAC_AsUser_Call Function un.TermDeskClearPersonalData 0
          ${If} ${Errors}
            MessageBox MB_OK|MB_ICONEXCLAMATION "未能清理发起卸载用户的个人信息，原数据可能仍然保留。"
          ${EndIf}
        ${Else}
          Call un.TermDeskClearPersonalData
        ${EndIf}
      ${EndIf}
    SectionEnd

    Function un.TermDeskRestoreCleanupSelection
      Push $0
      Push $1
      ${If} ${UAC_IsInnerInstance}
        ; Preserve the checkbox choice when Windows restarts the uninstaller for UAC.
        StrCpy $0 0
        StrCpy $1 0
        ClearErrors
        !insertmacro UAC_AsUser_GetSection Flags ${TermDeskPersonalDataSection} $0
        ${If} ${Errors}
          SectionSetFlags ${TermDeskPersonalDataSection} 0
        ${Else}
          IntOp $0 $0 & ${SF_SELECTED}
          SectionSetFlags ${TermDeskPersonalDataSection} $0
        ${EndIf}
        ; The outer process can elevate before customUnInit, so read its account live.
        StrCpy $0 ""
        ClearErrors
        !insertmacro UAC_AsUser_Call Function un.TermDeskReadDataOwner ${UAC_SYNCREGISTERS}
        ${IfNot} ${Errors}
          StrCpy $TermDeskDataOwner $0
        ${EndIf}
      ${Else}
        Call un.TermDeskReadDataOwner
        StrCpy $TermDeskDataOwner $0
      ${EndIf}
      ${If} $TermDeskDataOwner == ""
        StrCpy $TermDeskDataOwner "当前用户"
      ${EndIf}
      SectionSetText ${TermDeskPersonalDataSection} "清理用户「$TermDeskDataOwner」个人信息（包含主密码，不可恢复）"
      Pop $1
      Pop $0
    FunctionEnd

    Function un.TermDeskReadDataOwner
      UserInfo::GetName
      Pop $0
    FunctionEnd

    Function un.TermDeskClearCaches
      Push $0
      Push $1
      Push $2
      SetShellVarContext current
      ReadEnvStr $0 TEMP
      ${If} $0 == ""
        StrCpy $0 "$TEMP"
      ${EndIf}
      Call un.TermDeskRemoveCacheRoot
      StrCpy $0 "$LOCALAPPDATA"
      Call un.TermDeskRemoveCacheRoot
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
      Pop $2
      Pop $1
      Pop $0
    FunctionEnd

    Function un.TermDeskRemoveCacheRoot
      ${If} $0 == ""
        Return
      ${EndIf}
      GetFullPathName $1 "$0\TermDesk"
      GetFullPathName $2 "$APPDATA\TermDesk"
      ; Redirected profile directories can overlap on managed Windows systems.
      System::Call 'shlwapi::PathIsPrefixW(w r1, w r2) i.r0'
      ${If} $0 != 0
        Return
      ${EndIf}
      System::Call 'shlwapi::PathIsPrefixW(w r2, w r1) i.r0'
      ${If} $0 == 0
        ClearErrors
        RMDir /r "$1"
        IfFileExists "$1\." 0 +2
        DetailPrint "未能完全清理缓存目录 $1"
      ${EndIf}
    FunctionEnd

    Function un.TermDeskClearPersonalData
      SetShellVarContext current
      ${If} $APPDATA != ""
        ; Fixed application-owned directory only: never enumerate other Windows users.
        RMDir /r "$APPDATA\TermDesk"
        IfFileExists "$APPDATA\TermDesk" 0 termdesk_cleanup_finished
      ${EndIf}
      MessageBox MB_OK|MB_ICONEXCLAMATION "部分个人信息未能删除，请关闭仍在使用这些文件的程序后再清理。"
      termdesk_cleanup_finished:
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
    FunctionEnd
  !macroend
!endif
