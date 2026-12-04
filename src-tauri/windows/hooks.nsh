; MA Integrator: installer hooks.
; Written in ASCII only (NSIS reads a file without a BOM in the system code page).
;
; 0.6.20: if the previous version (product name "MultiAIChat", identifier com.multiaichat.desktop) is installed,
; treat it as not installed any more, so that two apps do not appear side by side.
; Removed: the previous program files, its shortcuts and its uninstall registration (current user only).
; NOT removed: its data (%APPDATA%\com.multiaichat.desktop, %LOCALAPPDATA%\com.multiaichat.desktop) and its saved keys.
; The new app copies them on its first start, and the person decides later in Settings whether to delete them.
;
; 0.6.21: install into the per-user program folder %LOCALAPPDATA%\Programs\<product name>
; (Windows' own place for per-user apps, FOLDERID_UserProgramFiles) instead of Tauri's default
; %LOCALAPPDATA%\<product name>. On some PCs the desktop cannot read the icon of an app placed
; under a new folder directly in %LOCALAPPDATA% and shows the blank "app" picture instead.
; Only the default place is moved; a folder the person chose is kept.
; When 0.8.0 was already in the default place, its program files are removed after the new ones
; are written, and the shortcuts (Start menu, desktop, taskbar pin) that point at it are pointed
; at the new place (an update with /UPDATE does not recreate shortcuts).
;
; Tauri's running-app check looks for the program by its PATH, so a copy running from an old place
; (0.8.0 in the default place, or MultiAIChat) is checked here too, before anything is written.
; Folders are removed only when empty (no recursive delete, links are never followed).
;
; 0.6.51: the product was renamed from "MA Integration" to "MA Integrator". The identifier
; is the same (only the name changed), so its data is shared and nothing is copied.
; If "MA Integration" is installed for the current user, it is treated as not installed any more:
; its program files, its uninstall registration and its Start menu / desktop shortcuts are removed,
; and a shortcut with the new name is made where an old one was (an update with /UPDATE does not
; make shortcuts). A taskbar pin with the old name is pointed at the new program.
; NOT removed: its data, its saved keys, and any file the person put into its folder.

!define MAIC_OLD_PRODUCT "MultiAIChat"
!define MAIC_OLD_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\MultiAIChat"
!define MAIC_OLD_MANUKEY "Software\multiaichat"
!define MAIC_OLD_EXE "multi-ai-chat.exe"

!define MAIC_PREV_PRODUCT "MA Integration"
!define MAIC_PREV_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\MA Integration"
!define MAIC_PREV_MANUPRODUCTKEY "Software\algoentertainment\MA Integration"

Var MaicMovedFrom
Var MaicOldDir
Var MaicPrevDir

; $MaicOldDir = install folder of MultiAIChat (current user), or "" when it is not installed
!macro MAIC_READ_OLD_DIR
  StrCpy $MaicOldDir ""
  ReadRegStr $R1 HKCU "${MAIC_OLD_UNINSTKEY}" "DisplayName"
  ${If} $R1 == "${MAIC_OLD_PRODUCT}"
    ReadRegStr $MaicOldDir HKCU "${MAIC_OLD_UNINSTKEY}" "InstallLocation"
    ; InstallLocation is stored with quotes
    StrCpy $R2 $MaicOldDir 1
    ${If} $R2 == '"'
      StrCpy $MaicOldDir $MaicOldDir "" 1
      StrCpy $MaicOldDir $MaicOldDir -1
    ${EndIf}
  ${EndIf}
!macroend

; $MaicPrevDir = install folder of "MA Integration" (current user), or "" when it is not installed
!macro MAIC_READ_PREV_DIR
  StrCpy $MaicPrevDir ""
  ReadRegStr $R1 HKCU "${MAIC_PREV_UNINSTKEY}" "DisplayName"
  ${If} $R1 == "${MAIC_PREV_PRODUCT}"
    ReadRegStr $MaicPrevDir HKCU "${MAIC_PREV_UNINSTKEY}" "InstallLocation"
    StrCpy $R2 $MaicPrevDir 1
    ${If} $R2 == '"'
      StrCpy $MaicPrevDir $MaicPrevDir "" 1
      StrCpy $MaicPrevDir $MaicPrevDir -1
    ${EndIf}
  ${EndIf}
!macroend

; A shortcut with the old name: make one with the new name (when there is none yet), then remove the old one
!macro MAIC_RENAME_SHORTCUT OLDLNK NEWLNK
  ${If} ${FileExists} "${OLDLNK}"
    ${IfNot} ${FileExists} "${NEWLNK}"
      CreateShortcut "${NEWLNK}" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "${NEWLNK}"
    ${EndIf}
    Delete "${OLDLNK}"
  ${EndIf}
!macroend

!macro MAIC_RETARGET_SHORTCUT LNK
  ${If} ${FileExists} "${LNK}"
    !insertmacro IsShortcutTarget "${LNK}" "$MaicMovedFrom\${MAINBINARYNAME}.exe"
    Pop $R3
    ${If} $R3 = 1
      !insertmacro SetShortcutTarget "${LNK}" "$INSTDIR\${MAINBINARYNAME}.exe"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $MaicMovedFrom ""
  ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
    StrCpy $MaicMovedFrom $INSTDIR
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    CreateDirectory "$INSTDIR"
    SetOutPath "$INSTDIR"
    ; Section Install already ran SetOutPath on the old place; remove it again when it is empty
    RMDir "$MaicMovedFrom"
    ${If} ${FileExists} "$MaicMovedFrom\${MAINBINARYNAME}.exe"
      !insertmacro CheckIfAppIsRunning "$MaicMovedFrom\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ${EndIf}
  ${EndIf}
  !insertmacro MAIC_READ_OLD_DIR
  ${If} $MaicOldDir != ""
  ${AndIf} ${FileExists} "$MaicOldDir\${MAIC_OLD_EXE}"
    !insertmacro CheckIfAppIsRunning "$MaicOldDir\${MAIC_OLD_EXE}" "${MAIC_OLD_PRODUCT}"
  ${EndIf}
  !insertmacro MAIC_READ_PREV_DIR
  ${If} $MaicPrevDir != ""
  ${AndIf} $MaicPrevDir != $INSTDIR
  ${AndIf} ${FileExists} "$MaicPrevDir\${MAINBINARYNAME}.exe"
    !insertmacro CheckIfAppIsRunning "$MaicPrevDir\${MAINBINARYNAME}.exe" "${MAIC_PREV_PRODUCT}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $MaicMovedFrom != ""
    ${If} ${FileExists} "$MaicMovedFrom\${MAINBINARYNAME}.exe"
      Delete "$MaicMovedFrom\${MAINBINARYNAME}.exe"
      Delete "$MaicMovedFrom\uninstall.exe"
      Delete "$MaicMovedFrom\THIRD-PARTY-LICENSES.md"
      Delete "$MaicMovedFrom\THIRD-PARTY-NOTICES.txt"
    ${EndIf}
    RMDir "$MaicMovedFrom"
    !insertmacro MAIC_RETARGET_SHORTCUT "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !insertmacro MAIC_RETARGET_SHORTCUT "$DESKTOP\${PRODUCTNAME}.lnk"
    !insertmacro MAIC_RETARGET_SHORTCUT "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${PRODUCTNAME}.lnk"
  ${EndIf}
  !insertmacro MAIC_READ_OLD_DIR
  ${If} $MaicOldDir != ""
    ${If} $MaicOldDir != $INSTDIR
      Delete "$MaicOldDir\${MAIC_OLD_EXE}"
      Delete "$MaicOldDir\uninstall.exe"
      Delete "$MaicOldDir\THIRD-PARTY-LICENSES.md"
      Delete "$MaicOldDir\THIRD-PARTY-NOTICES.txt"
      RMDir "$MaicOldDir"
    ${EndIf}
    Delete "$SMPROGRAMS\${MAIC_OLD_PRODUCT}.lnk"
    Delete "$DESKTOP\${MAIC_OLD_PRODUCT}.lnk"
    DeleteRegKey HKCU "${MAIC_OLD_UNINSTKEY}"
    DeleteRegKey HKCU "${MAIC_OLD_MANUKEY}\${MAIC_OLD_PRODUCT}"
    DeleteRegKey /ifempty HKCU "${MAIC_OLD_MANUKEY}"
  ${EndIf}
  !insertmacro MAIC_READ_PREV_DIR
  ${If} $MaicPrevDir != ""
    ${If} $MaicPrevDir != $INSTDIR
      Delete "$MaicPrevDir\${MAINBINARYNAME}.exe"
      Delete "$MaicPrevDir\uninstall.exe"
      Delete "$MaicPrevDir\THIRD-PARTY-LICENSES.md"
      Delete "$MaicPrevDir\THIRD-PARTY-NOTICES.txt"
      RMDir "$MaicPrevDir"
    ${EndIf}
    !insertmacro MAIC_RENAME_SHORTCUT "$SMPROGRAMS\${MAIC_PREV_PRODUCT}.lnk" "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !insertmacro MAIC_RENAME_SHORTCUT "$DESKTOP\${MAIC_PREV_PRODUCT}.lnk" "$DESKTOP\${PRODUCTNAME}.lnk"
    StrCpy $MaicMovedFrom $MaicPrevDir
    !insertmacro MAIC_RETARGET_SHORTCUT "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${MAIC_PREV_PRODUCT}.lnk"
    DeleteRegKey HKCU "${MAIC_PREV_UNINSTKEY}"
    DeleteRegKey HKCU "${MAIC_PREV_MANUPRODUCTKEY}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
!macroend

; 0.6.65: "start in the background when signing in" is a value named after the product under
; HKCU\...\Run (and the Task Manager switch under ...\StartupApproved\Run). Remove both on a real
; uninstall only. Keep them on an update (/UPDATE), and when an installer removes the previous version
; before installing a new one: then the uninstaller runs in place, so $EXEDIR is the install folder
; (a normal uninstall first copies itself to a temporary folder and runs from there).
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $EXEDIR != $INSTDIR
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  ${EndIf}
!macroend
