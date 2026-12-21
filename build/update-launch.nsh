!include Win\COM.nsh
!include Win\Propkey.nsh

; A retained .lnk may still track the previous executable's file ID. Read
; the link's own AppUserModelID without asking Shell to resolve its target.
!macro suiraRefreshShortcut LINK
  ${If} ${FileExists} "${LINK}"
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    System::Call 'shell32::SHGetPropertyStoreFromParsingName(w "${LINK}", p 0, i 1, g "${IID_IPropertyStore}", *p.r0) i.r1'
    ${If} $1 == 0
      System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.r2'
      System::Call '*${SYSSTRUCT_PROPVARIANT}(0,0,0)p.r3'
      ${IPropertyStore::GetValue} $0 '($2,$3).r1'
      ${IUnknown::Release} $0 ""
      StrCpy $4 ""
      ${If} $1 == 0
        System::Call 'propsys::PropVariantToString(p r3, w .r4, i ${NSIS_MAX_STRLEN}) i.r1'
      ${EndIf}
      System::Call 'ole32::PropVariantClear(p r3)'
      System::Free $3
      System::Free $2
      ${If} $4 == "${APP_ID}"
        CreateShortCut "${LINK}" "$launchLink" "" "$launchLink" 0 "" "" "${APP_DESCRIPTION}"
        ${IfNot} ${Errors}
          WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
          System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w "${LINK}", p 0)'
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
    ClearErrors
  ${EndIf}
!macroend

!macro suiraPrepareLaunch
  ; Override electron-builder's Start Menu fallback BEFORE its StartApp
  ; macro runs. Keep its --updated argument and non-elevated launch.
  SetOutPath "$INSTDIR"
  StrCpy $launchLink "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${IfNot} ${FileExists} "$launchLink"
  ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
    SetErrorLevel 2
    Abort "随序安装文件不完整，请重新运行完整安装包。"
  ${EndIf}
  ${If} $keepShortcuts == "true"
    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      !insertmacro suiraRefreshShortcut "$newStartMenuLink"
    !endif
    !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
      ${IfNot} ${isNoDesktopShortcut}
        !insertmacro suiraRefreshShortcut "$newDesktopLink"
      ${EndIf}
    !endif
  ${EndIf}
!macroend
