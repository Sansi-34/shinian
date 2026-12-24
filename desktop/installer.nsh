; Common setup/uninstall macros. The app GUID, version and file hashes are compiled
; from electron-builder's package, never read from a user-editable removal list.
!define SHINIAN_KEY "Software\${APP_GUID}"
!define SHINIAN_UNINSTALL "Uninstall Shinian.exe"
!tempfile GUARD
!system 'node "${PROJECT_DIR}\desktop\installer\buildGuard.mjs" "${APP_64}" "${GUARD}" "${APP_GUID}" "${VERSION}"' = 0

!macro trimTrailingSlashes var
  Push $R9
  ${Do}
    StrLen $R9 ${var}
    ${If} $R9 <= 0
      ${ExitDo}
    ${EndIf}
    StrCpy $R9 ${var} 1 -1
    ${If} $R9 != "\"
      ${ExitDo}
    ${EndIf}
    StrCpy ${var} ${var} -1
  ${Loop}
  Pop $R9
!macroend

!macro setupEnvironment
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "拾念需要 64 位 Windows。" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  SetShellVarContext current
  SetRegView 64
  InitPluginsDir
!macroend

!macro failSetup text
  MessageBox MB_ICONSTOP|MB_OK "${text}" /SD IDOK
  SetErrorLevel 1
  Quit
!macroend

!macro runGuard operation source
  SetOutPath "$PLUGINSDIR"
  File "/oname=ShinianSetup.exe" "${GUARD}"
  StrCpy $R0 "$INSTDIR"
  StrCpy $R1 "${source}"
  !insertmacro trimTrailingSlashes $R0
  !insertmacro trimTrailingSlashes $R1
  ClearErrors
  ExecWait '"$PLUGINSDIR\ShinianSetup.exe" ${operation} "$R0" "$R1"' $0
  ${If} ${Errors}
    !insertmacro failSetup "无法运行安装助手，请检查本机 .NET Framework 和临时目录权限。"
  ${EndIf}
  ${If} $0 != 0
    StrCpy $3 ""
    ClearErrors
    FileOpen $1 "$PLUGINSDIR\reason.txt" r
    ${IfNot} ${Errors}
      readReason_${operation}:
        ClearErrors
        FileReadUTF16LE $1 $2
        IfErrors doneReading_${operation}
        StrCpy $3 "$3$2"
        Goto readReason_${operation}
      doneReading_${operation}:
      FileClose $1
    ${EndIf}
    ${If} $3 == ""
      !insertmacro failSetup "拾念未完成操作（退出码：$0）。请检查本机 .NET Framework 4.x 运行环境与目录权限。"
    ${Else}
      !insertmacro failSetup "拾念未完成操作。$\r$\n$3"
    ${EndIf}
  ${EndIf}
!macroend

!macro addShinianLink folder
  StrCpy $R0 "$INSTDIR"
  !insertmacro trimTrailingSlashes $R0
  StrCpy $R2 "0"
  ${IfNot} ${FileExists} "${folder}\${SHORTCUT_NAME}.lnk"
    StrCpy $R2 "1"
  ${Else}
    StrCpy $0 1
    ClearErrors
    ExecWait '"$PLUGINSDIR\ShinianSetup.exe" should-refresh-link "$R0" "${folder}\${SHORTCUT_NAME}.lnk"' $0
    ${IfNot} ${Errors}
    ${AndIf} $0 == 0
      StrCpy $R2 "1"
    ${EndIf}
  ${EndIf}
  ${If} $R2 == "1"
    ClearErrors
    CreateShortCut "${folder}\${SHORTCUT_NAME}.lnk" "$R0\shinian.exe"
    ${IfNot} ${Errors}
      WinShell::SetLnkAUMI "${folder}\${SHORTCUT_NAME}.lnk" "${APP_ID}"
    ${EndIf}
  ${EndIf}
!macroend

!macro removeShinianLink folder
  ${If} ${FileExists} "${folder}\${SHORTCUT_NAME}.lnk"
    StrCpy $R0 "$INSTDIR"
    !insertmacro trimTrailingSlashes $R0
    StrCpy $0 1
    ClearErrors
    ExecWait '"$PLUGINSDIR\ShinianSetup.exe" owns-link "$R0" "${folder}\${SHORTCUT_NAME}.lnk"' $0
    ${IfNot} ${Errors}
    ${AndIf} $0 == 0
      WinShell::UninstShortcut "${folder}\${SHORTCUT_NAME}.lnk"
      Delete "${folder}\${SHORTCUT_NAME}.lnk"
    ${EndIf}
  ${EndIf}
!macroend
