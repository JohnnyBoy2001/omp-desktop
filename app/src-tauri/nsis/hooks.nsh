; OMP Desktop hooks for Tauri's NSIS template (bundle.windows.nsis.installerHooks).
; The template includes this file before it declares its variables and product defines, so everything that uses
; them lives in macros, which expand where the template inserts them.

; The finish page's run checkbox launches the GUI; the GUI starts the host, and the host registers login autostart
; on its first run.
!define MUI_FINISHPAGE_RUN_TEXT "&Launch OMP Desktop"

!define OMP_HOST_EXE "omp-desktop-host.exe"
!define OMP_HOLDER_EXE "omp-pty-holder-v1.exe"
; The bundled ConPTY's console host (vendor/conpty), one per host-owned PTY. It exits when its host does; a straggler
; would lock the file the install replaces.
!define OMP_CONSOLE_EXE "OpenConsole.exe"
; Registered by the host itself (crates/omp-desktop-host/src/integration.rs), always per user.
!define OMP_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define OMP_RUN_VALUE "OmpDesktopHost"
!define OMP_AUMID_KEY "Software\Classes\AppUserModelId\OmpDesktop.Host"
!define OMP_PROTOCOL_KEY "Software\Classes\omp-desktop-host"
; The host's data dir (settings, logs, browser profiles): user data, removed only on request.
!define OMP_DATA_DIR "$LOCALAPPDATA\OmpDesktop"

; Force-stop every process running the image `exe` via Restart Manager (as the template's own app check does, minus
; its prompt). Label-free, so it can be inserted more than once per section. Clobbers $0 and $R0.
!macro OMP_FORCE_STOP exe
  ${If} ${FileExists} "${exe}"
    !insertmacro RestartManager_StartSession $R0
    ${If} $R0 != ""
      !insertmacro RestartManager_RegisterFile $R0 "${exe}"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
      ${EndIf}
      !insertmacro RestartManager_EndSession $R0
    ${EndIf}
  ${EndIf}
!macroend

; Stop OMP Desktop before its files are removed (uninstall): a plain quit, which saves no sessions for restore.
!macro OMP_STOP_APP
  ${If} ${FileExists} "$INSTDIR\${OMP_HOST_EXE}"
    DetailPrint "Stopping OMP Desktop..."
    ; Graceful, like tray Quit: the host tells connected GUIs to exit (so none relaunches it), ends its sessions,
    ; removes host.json and exits. Always the real host, even if the installer inherited a test-host override.
    System::Call 'kernel32::SetEnvironmentVariableW(w "OMP_DESKTOP_HOST_FILE", p 0)'
    nsExec::ExecToLog '"$INSTDIR\${OMP_HOST_EXE}" --quit'
    Pop $0
  ${EndIf}
  ; Anything still running from $INSTDIR (a hung host, isolated test instances). GUI first: a GUI that lost its host
  ; would start it again.
  !insertmacro OMP_FORCE_STOP "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro OMP_FORCE_STOP "$INSTDIR\${OMP_HOST_EXE}"
  !insertmacro OMP_FORCE_STOP "$INSTDIR\${OMP_HOLDER_EXE}"
  !insertmacro OMP_FORCE_STOP "$INSTDIR\${OMP_CONSOLE_EXE}"
!macroend

; Stop OMP Desktop before an install replaces its files, asking the host to save its GUI-started sessions and
; terminals first (`--quit --restore`); the next host start reopens them. The host CLI first waits up to 60 s for
; sessions busy on a turn or waiting for input (exit 3 if some still are), and exits 4 when the host cannot save the
; sessions (the host then keeps running). Silent and passive installs stop busy sessions anyway (their turn is
; interrupted) and, after exit 4, stop the host without saving (its sessions end). Interactive installs ask Try Again
; (wait 60 s more / save again), Continue (stop busy sessions now / stop without saving) or Cancel (abort the install:
; nothing is replaced and OMP Desktop keeps running). An installed host that predates --restore rejects these flags
; with exit 2 and gets a plain --quit (no restore). Label-free. Clobbers $0, $1, $R0, $R1.
!macro OMP_STOP_APP_FOR_UPGRADE
  ${If} ${FileExists} "$INSTDIR\${OMP_HOST_EXE}"
    ; Always the real host, even if the installer inherited a test-host override.
    System::Call 'kernel32::SetEnvironmentVariableW(w "OMP_DESKTOP_HOST_FILE", p 0)'
    DetailPrint "Waiting up to 60 s for OMP sessions to finish their turn..."
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
      nsExec::ExecToLog '"$INSTDIR\${OMP_HOST_EXE}" --quit --detach --restore --wait-idle 60 --if-busy quit'
      Pop $0
      ${If} $0 == 4
        DetailPrint "OMP Desktop could not save its sessions for restore: stopping it without saving them..."
        nsExec::ExecToLog '"$INSTDIR\${OMP_HOST_EXE}" --quit'
        Pop $0
      ${EndIf}
    ${Else}
      ; The CLI's "waiting for N busy session(s) ...: <names>" and "restore NOT saved: <error>" lines explain the
      ; prompts.
      SetDetailsView show
      ; The restore quit to run next: Continue on busy sessions drops the wait; Try Again reruns the same one.
      StrCpy $R1 "--quit --detach --restore --wait-idle 60 --if-busy abort"
      ${Do}
        nsExec::ExecToLog '"$INSTDIR\${OMP_HOST_EXE}" $R1'
        Pop $0
        ${If} $0 == 3
          StrCpy $1 "OMP Desktop sessions are still working on a turn or waiting for your answer (named in the details list)."
          StrCpy $1 "$1$\r$\n$\r$\nTry Again: wait up to 60 more seconds."
          StrCpy $1 "$1$\r$\nContinue: stop them now. Their current turn is interrupted; they reopen from their last saved message."
          StrCpy $1 "$1$\r$\nCancel: cancel the installation. OMP Desktop keeps running."
          ; NSIS's MessageBox has no Try Again/Continue buttons. 0x10136 = MB_CANCELTRYCONTINUE | MB_ICONEXCLAMATION |
          ; MB_DEFBUTTON2 | MB_SETFOREGROUND. Returns IDCANCEL 2 (also the close box), IDTRYAGAIN 10, IDCONTINUE 11.
          System::Call 'user32::MessageBoxW(p $HWNDPARENT, w r1, w "${PRODUCTNAME}", i 0x10136) i .r1'
          ${If} $1 = 11
            DetailPrint "Stopping OMP Desktop; busy sessions are interrupted..."
            StrCpy $R1 "--quit --restore"
          ${ElseIf} $1 = 10
            DetailPrint "Waiting up to 60 s more for OMP sessions to finish their turn..."
          ${Else}
            Abort "Cancelled: OMP Desktop sessions are still working. Nothing was replaced; OMP Desktop keeps running."
          ${EndIf}
        ${ElseIf} $0 == 4
          StrCpy $1 "OMP Desktop could not save its sessions and terminals to restore them after the update (the reason is in the details list). It is still running; nothing was stopped."
          StrCpy $1 "$1$\r$\n$\r$\nTry Again: try to save them again."
          StrCpy $1 "$1$\r$\nContinue: stop OMP Desktop without saving them. Its sessions and terminals end and do not reopen after the update."
          StrCpy $1 "$1$\r$\nCancel: cancel the installation. OMP Desktop keeps running."
          System::Call 'user32::MessageBoxW(p $HWNDPARENT, w r1, w "${PRODUCTNAME}", i 0x10136) i .r1'
          ${If} $1 = 11
            DetailPrint "Stopping OMP Desktop without saving its sessions..."
            nsExec::ExecToLog '"$INSTDIR\${OMP_HOST_EXE}" --quit'
            Pop $0
            ${ExitDo}
          ${ElseIf} $1 = 10
            DetailPrint "Trying again to save OMP sessions for restore..."
          ${Else}
            Abort "Cancelled: OMP Desktop could not save its sessions. Nothing was replaced; OMP Desktop keeps running."
          ${EndIf}
        ${Else}
          ${ExitDo}
        ${EndIf}
      ${Loop}
    ${EndIf}
    ${If} $0 == 2
      DetailPrint "The installed OMP Desktop predates session restore: stopping it without saving sessions..."
      nsExec::ExecToLog '"$INSTDIR\${OMP_HOST_EXE}" --quit'
      Pop $0
    ${EndIf}
  ${EndIf}
  !insertmacro OMP_FORCE_STOP "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro OMP_FORCE_STOP "$INSTDIR\${OMP_HOST_EXE}"
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Upgrade in place: the running host and GUI lock the files about to be replaced. The host saves its sessions for
  ; the new host to restore.
  !insertmacro OMP_STOP_APP_FOR_UPGRADE
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro OMP_STOP_APP
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; An updater-driven uninstall (/UPDATE) keeps the integration for the version being installed.
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "${OMP_RUN_KEY}" "${OMP_RUN_VALUE}"
    DeleteRegKey HKCU "${OMP_AUMID_KEY}"
    DeleteRegKey HKCU "${OMP_PROTOCOL_KEY}"
    ; Records that login autostart was registered; without it a later install registers autostart again.
    Delete "${OMP_DATA_DIR}\host-state.json"
    ; A restore manifest (session list and terminal scrollback) that no host consumed.
    RMDir /r "${OMP_DATA_DIR}\restore"
    ; The template keeps its remembered install location unless app data is deleted; a per-user app at a fixed
    ; path gains nothing from it, so leave no registry trace.
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    ${If} $DeleteAppDataCheckboxState = 1
      RMDir /r "${OMP_DATA_DIR}"
    ${EndIf}
  ${EndIf}
!macroend
