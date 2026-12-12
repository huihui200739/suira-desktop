Unicode true
!include LogicLib.nsh
!include FileFunc.nsh
RequestExecutionLevel user
SetCompressor /SOLID lzma
ManifestSupportedOS win10

!ifndef PRODUCT_NAME
  !define PRODUCT_NAME "Suira SUIRA"
!endif
!ifndef PRODUCT_VERSION
  !define PRODUCT_VERSION "0.0.0"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR is required"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "Suira-Native-${PRODUCT_VERSION}-x64.exe"
!endif

Name "${PRODUCT_NAME} ${PRODUCT_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\suira-desktop-native"
InstallDirRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "InstallLocation"
BrandingText "随序 SUIRA"
Icon "${STAGE_DIR}\assets\icon.ico"
UninstallIcon "${STAGE_DIR}\assets\icon.ico"
VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey /LANG=2052 "CompanyName" "huihui200739"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Copyright (C) 2026 Suira"
VIAddVersionKey /LANG=2052 "FileDescription" "随序 SUIRA 原生宿主"
VIAddVersionKey /LANG=2052 "FileVersion" "${PRODUCT_VERSION}"

PageEx directory
  DirText "选择随序原生版安装目录"
PageExEnd
PageEx instfiles
PageExEnd
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
  ${GetParameters} $0
  ${GetOptions} $0 "/wait-host=" $1
  ${If} $1 != ""
    System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r1) p.r2'
    ${If} $2 != 0
      System::Call 'kernel32::WaitForSingleObject(p r2, i 30000) i.r3'
      System::Call 'kernel32::CloseHandle(p r2)'
      ${If} $3 != 0
        MessageBox MB_OK|MB_ICONSTOP "随序仍在关闭，请确认文档已保存后重试更新。"
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "Suira Native" SEC_MAIN
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*"
  WriteUninstaller "$INSTDIR\Uninstall Suira Native.exe"

  CreateDirectory "$SMPROGRAMS\Suira Native"
  CreateShortCut "$SMPROGRAMS\Suira Native\Suira Native.lnk" "$INSTDIR\suira-host.exe" "" "$INSTDIR\assets\icon.ico" 0
  CreateShortCut "$DESKTOP\Suira Native.lnk" "$INSTDIR\suira-host.exe" "" "$INSTDIR\assets\icon.ico" 0

  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "Publisher" "huihui200739"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "UninstallString" "$\"$INSTDIR\Uninstall Suira Native.exe$\""
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "DisplayIcon" "$INSTDIR\assets\icon.ico"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative" "NoRepair" 1

  WriteRegStr HKCU "Software\Classes\suira" "" "URL:Suira"
  WriteRegStr HKCU "Software\Classes\suira" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\suira\DefaultIcon" "" "$INSTDIR\assets\icon.ico"
  WriteRegStr HKCU "Software\Classes\suira\shell\open\command" "" "$\"$INSTDIR\suira-host.exe$\" $\"%1$\""

  WriteRegNone HKCU "Software\Classes\.md\OpenWithProgids" "Suira.Markdown"
  WriteRegNone HKCU "Software\Classes\.markdown\OpenWithProgids" "Suira.Markdown"
  WriteRegStr HKCU "Software\Classes\Suira.Markdown" "" "Markdown document"
  WriteRegStr HKCU "Software\Classes\Suira.Markdown" "FriendlyAppName" "${PRODUCT_NAME} Markdown"
  WriteRegStr HKCU "Software\Classes\Suira.Markdown\DefaultIcon" "" "$INSTDIR\assets\icon.ico"
  WriteRegStr HKCU "Software\Classes\Suira.Markdown\shell\open\command" "" "$\"$INSTDIR\suira-host.exe$\" $\"%1$\""
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$DESKTOP\Suira Native.lnk"
  Delete "$SMPROGRAMS\Suira Native\Suira Native.lnk"
  RMDir "$SMPROGRAMS\Suira Native"

  ReadRegStr $0 HKCU "Software\Classes\suira\shell\open\command" ""
  ${If} $0 == '$\"$INSTDIR\suira-host.exe$\" $\"%1$\"'
    DeleteRegKey HKCU "Software\Classes\suira"
  ${EndIf}
  ReadRegStr $0 HKCU "Software\Classes\Suira.Markdown\shell\open\command" ""
  ${If} $0 == '$\"$INSTDIR\suira-host.exe$\" $\"%1$\"'
    DeleteRegValue HKCU "Software\Classes\.md\OpenWithProgids" "Suira.Markdown"
    DeleteRegValue HKCU "Software\Classes\.markdown\OpenWithProgids" "Suira.Markdown"
    DeleteRegKey HKCU "Software\Classes\Suira.Markdown"
  ${EndIf}
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SuiraNative"

  RMDir /r "$INSTDIR"
SectionEnd
