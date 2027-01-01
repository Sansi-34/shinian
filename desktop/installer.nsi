; The stock install section invokes the previously registered uninstaller *before*
; customInstall. The 0.1.0 uninstaller recursively removes user-added files.
; Neither this script nor the guard executes any code in the previous installation.
!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"

!ifndef SHINIAN_START_MENU_DIR
  !define SHINIAN_START_MENU_DIR "$SMPROGRAMS"
!endif
!ifndef SHINIAN_DESKTOP_DIR
  !define SHINIAN_DESKTOP_DIR "$DESKTOP"
!endif

RequestExecutionLevel user
Name "拾念 SHINIAN"
BrandingText "拾念 SHINIAN ${VERSION}"
InstallDir "$LOCALAPPDATA\Programs\${APP_FILENAME}"
InstallDirRegKey HKCU "${SHINIAN_KEY}" "InstallLocation"
CRCCheck force
ShowInstDetails show
ShowUninstDetails show

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TEXT "安装前请完全退出拾念。$\r$\n$\r$\n已有安装请保留原路径，无需先卸载。安装和卸载均会保留工作空间 data、本机配置和密钥 app-data 以及自行存放的文件。$\r$\n$\r$\n升级前建议在「设置 → 备份与恢复」创建完整备份，并单独保存恢复密钥。"
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "选择拾念的安装位置。选择盘符或普通父目录时，将在其下自动创建 ${APP_FILENAME} 文件夹。升级或重装时，请选择原程序目录，保留原工作空间和本机配置。"
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_PAGE_CUSTOMFUNCTION_PRE prepareDirectory
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\shinian.exe"
!define MUI_FINISHPAGE_TEXT "拾念已安装完成。$\r$\n$\r$\n如果本次升级替换了旧程序文件，副本和文件对应表保存在安装目录下的 Shinian-previous-* 文件夹（后续版本升级时会自动仅保留最近 1 份官方程序备份，疑似用户修改的同名文件会一直保留）。请在拾念的「设置 → 备份与恢复」中备份个人数据。"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "请完全退出拾念。卸载只移除与当前版本校验一致的程序文件。工作空间 data、本机配置和密钥 app-data、修改过的文件及其他个人文件均会保留。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH
!insertmacro addLangs

Function .onInit
  !insertmacro setupEnvironment
  IntOp $0 ${APP_64_UNPACKED_SIZE} * 2
  IntOp $0 $0 + 65536
  SectionSetSize 0 $0
FunctionEnd

Function un.onInit
  !insertmacro setupEnvironment
FunctionEnd

Function prepareDirectory
  ; GUI selection of a parent directory gets a dedicated app folder.
  ; Strip trailing slashes first so a drive root like D:\ becomes D:\Shinian
  ; (never D:\\Shinian). A generic data/ or app-data/ folder is not evidence
  ; that the parent was an installation. Preserve recognizable vaults even
  ; when damaged so the startup checks can explain the problem.
  ${IfNot} ${Silent}
    !insertmacro trimTrailingSlashes $INSTDIR
    ReadRegStr $0 HKCU "${SHINIAN_KEY}" "InstallLocation"
    ${If} $0 == ""
      StrLen $2 $INSTDIR
      ${If} $2 == 2
        StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
      ${ElseIfNot} ${FileExists} "$INSTDIR\data\.shinian\*.*"
      ${AndIfNot} ${FileExists} "$INSTDIR\app-data\app-config.json"
      ${AndIfNot} ${FileExists} "$INSTDIR\app-data\keystore\*.*"
      ${AndIfNot} ${FileExists} "$INSTDIR\.shinian\*.*"
      ${AndIfNot} ${FileExists} "$INSTDIR\shinian.exe"
      ${AndIfNot} ${FileExists} "$INSTDIR\${SHINIAN_UNINSTALL}"
        ${GetFileName} "$INSTDIR" $1
        ${If} $1 != "${APP_FILENAME}"
          StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "拾念 SHINIAN"
  SetOutPath "$PLUGINSDIR"
  ; Verify temporary drive free space (1.5x unpacked payload + 32 MB margin)
  ; before extracting app-64.7z so disk-full reports a clear message instead of
  ; misreporting a checksum failure.
  System::Call 'kernel32::GetDiskFreeSpaceExW(t "$PLUGINSDIR", *l .r1, i 0, i 0) i .r0'
  ${If} $0 != 0
    System::Int64Op $1 / 1048576
    Pop $3
    IntOp $2 ${APP_64_UNPACKED_SIZE} * 3
    IntOp $2 $2 / 2
    IntOp $2 $2 + 32768
    IntOp $2 $2 / 1024
    ${If} $3 < $2
      !insertmacro failSetup "系统临时目录所在磁盘剩余空间不足（至少需要 $2 MB，当前可用 $3 MB），请清理临时目录磁盘空间后重试。"
    ${EndIf}
  ${EndIf}

  DetailPrint "正在校验安装包…"
  SetCompress off
  ClearErrors
  File "/oname=app-64.7z" "${APP_64}"
  ${If} ${Errors}
    !insertmacro failSetup "释放安装包临时文件失败，请检查系统临时目录剩余磁盘空间和写入权限。"
  ${EndIf}
  SetCompress auto
  ${StdUtils.HashFile} $0 "SHA2-512" "$PLUGINSDIR\app-64.7z"
  ${If} $0 != "${APP_64_HASH}"
    Delete "$PLUGINSDIR\app-64.7z"
    !insertmacro failSetup "安装包校验失败，请重新获取安装包。"
  ${EndIf}

  DetailPrint "正在准备程序文件…"
  SetOutPath "$PLUGINSDIR\payload"
  ClearErrors
  Nsis7z::Extract "$PLUGINSDIR\app-64.7z"
  ${If} ${Errors}
    Delete "$PLUGINSDIR\app-64.7z"
    !insertmacro failSetup "解压安装包失败，请检查系统临时目录剩余磁盘空间后重试。"
  ${EndIf}
  Delete "$PLUGINSDIR\app-64.7z"
  ${IfNot} ${FileExists} "$PLUGINSDIR\payload\shinian.exe"
    !insertmacro failSetup "解压安装包未完成，请检查系统临时目录剩余磁盘空间后重试。"
  ${EndIf}

  ClearErrors
  WriteUninstaller "$PLUGINSDIR\payload\${SHINIAN_UNINSTALL}"
  ${If} ${Errors}
    !insertmacro failSetup "准备卸载程序失败，请检查系统临时目录剩余磁盘空间和写入权限。"
  ${EndIf}

  DetailPrint "正在检查原目录并安装拾念…"
  ReadRegStr $R4 HKCU "${SHINIAN_KEY}" "KeepShortcuts"
  !insertmacro runGuard "install" "$PLUGINSDIR\payload"
  SetOutPath "$INSTDIR"
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    !insertmacro addShinianLink "${SHINIAN_START_MENU_DIR}"
  !endif
  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
    ${IfNot} ${isNoDesktopShortcut}
      !insertmacro addShinianLink "${SHINIAN_DESKTOP_DIR}"
    ${EndIf}
  !endif
  SetErrorLevel 0
SectionEnd

Section "Uninstall"
  DetailPrint "正在核对程序文件，保留个人数据…"
  !insertmacro runGuard "remove" "$EXEPATH"
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    !insertmacro removeShinianLink "${SHINIAN_START_MENU_DIR}"
  !endif
  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
    !insertmacro removeShinianLink "${SHINIAN_DESKTOP_DIR}"
  !endif
  SetErrorLevel 0
SectionEnd

!delfile "${GUARD}"
