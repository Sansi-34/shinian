; 拾念 SHINIAN · NSIS 一体式安装与数据保护脚本
;
; 目的（方案 B：一体式安装文件夹）：
;  1. 安装完成后自动在用户选定的安装目录 `$INSTDIR` 内建立 `data`（用户数据）
;     与 `app-data`（配置、密钥信封与日志）两个独立文件夹，做到开箱即用；
;  2. 覆盖升级或卸载程序时，只清理程序本体文件，**保留 `$INSTDIR\data` 与 `$INSTDIR\app-data`**，
;     避免 electron-builder 默认的 `RMDir /r $INSTDIR` 把用户数据一并清空。

!macro customInstall
  CreateDirectory "$INSTDIR\data"
  CreateDirectory "$INSTDIR\app-data"
!macroend

!macro customRemoveFiles
  ; 退出安装目录句柄占用，确保目录项可被正常删除
  SetOutPath $TEMP

  ; 逐项清理 `$INSTDIR` 下的程序文件与子目录，严格跳过 `data` 与 `app-data`
  Push $R0
  Push $R1
  FindFirst $R0 $R1 "$INSTDIR\*.*"
  shinian_remove_loop:
    StrCmp $R1 "" shinian_remove_done
    StrCmp $R1 "." shinian_remove_next
    StrCmp $R1 ".." shinian_remove_next
    StrCmp $R1 "data" shinian_remove_next
    StrCmp $R1 "app-data" shinian_remove_next

    IfFileExists "$INSTDIR\$R1\*.*" shinian_remove_dir shinian_remove_file

    shinian_remove_dir:
      RMDir /r "$INSTDIR\$R1"
      Goto shinian_remove_next

    shinian_remove_file:
      Delete /REBOOTOK "$INSTDIR\$R1"
      Goto shinian_remove_next

    shinian_remove_next:
      FindNext $R0 $R1
      Goto shinian_remove_loop

  shinian_remove_done:
    FindClose $R0
  Pop $R1
  Pop $R0

  ; 仅在安装目录已完全为空时才移除外壳目录（保留含 data/app-data 的文件夹）
  RMDir "$INSTDIR"
!macroend
