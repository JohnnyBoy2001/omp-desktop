; OMP Desktop hooks for Tauri's NSIS template (bundle.windows.nsis.installerHooks).
; The template includes this file before it declares its variables and product defines, so everything that uses
; them lives in macros, which expand where the template inserts them.

; The finish page's run checkbox launches the GUI; the GUI starts the host, and the host registers login autostart
; on its first run.
!define MUI_FINISHPAGE_RUN_TEXT "&Launch OMP Desktop"

!define OMP_HOST_EXE "omp-desktop-host.exe"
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

; Stop OMP Desktop before its files are replaced or removed.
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
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Upgrade in place: the running host and GUI lock the files about to be replaced.
  !insertmacro OMP_STOP_APP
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
    ; The template keeps its remembered install location unless app data is deleted; a per-user app at a fixed
    ; path gains nothing from it, so leave no registry trace.
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    ${If} $DeleteAppDataCheckboxState = 1
      RMDir /r "${OMP_DATA_DIR}"
    ${EndIf}
  ${EndIf}
!macroend
