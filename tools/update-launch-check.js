'use strict';
// Real NSIS + Shell links in a temporary directory. Never launch the user's app.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {NsisScriptGenerator} = require('app-builder-lib/out/targets/nsis/nsisScriptGenerator');

module.exports = function checkLaunch({root, tmp, compile, run}) {
  const templates = path.join(root, 'node_modules/app-builder-lib/templates/nsis');
  const cache = path.join(process.env.LOCALAPPDATA, 'electron-builder/Cache/nsis-resources-3.4.1');
  const plugins = fs.readdirSync(cache).map(dir => path.join(cache, dir, 'plugins/x86-unicode')).find(fs.existsSync);
  const nsis = new NsisScriptGenerator();
  nsis.addPluginDir('x86-unicode', plugins);
  nsis.include(path.join(templates, 'include/StdUtils.nsh'));
  nsis.flags(['updated','force-run','no-desktop-shortcut']);
  const installSection = fs.readFileSync(path.join(templates, 'installSection.nsh'), 'utf8');
  assert.match(installSection, /StrCpy \$launchLink "\$newStartMenuLink"[\s\S]+!insertmacro customInstall[\s\S]+!insertmacro StartApp/);
  assert.match(fs.readFileSync(path.join(root, 'build/installer.nsh'), 'utf8'), /!macro customInstall\s+!insertmacro suiraPrepareLaunch/);

  const dir = path.join(tmp, '随序 install');
  fs.mkdirSync(path.join(dir, 'resources'), {recursive: true});
  const asar = path.join(dir, 'resources/app.asar');
  fs.writeFileSync(asar, 'fixture');
  const exe = path.join(dir, '随序.exe');
  compile('probe', `Unicode true
OutFile "${exe}"
RequestExecutionLevel user
SilentInstall silent
Section
  FileOpen $0 "$EXEDIR\\started.txt" a
  FileSeek $0 0 END
  FileWrite $0 "$CMDLINE$\\n"
  FileClose $0
SectionEnd`);
  const fixture = compile('launch', `Unicode true
OutFile "${tmp}\\launch.exe"
RequestExecutionLevel user
SilentInstall silent
!include LogicLib.nsh
!define PRODUCT_NAME "Probe"
!define PRODUCT_FILENAME "随序"
!define VERSION "1"
!define APP_ID "com.suira.fixture"
!define APP_DESCRIPTION "test"
${nsis.build()}
!include "${templates}\\common.nsh"
!include "${root}\\build\\update-launch.nsh"
Var keepShortcuts
Var launchLink
Var newDesktopLink
Var newStartMenuLink
Section
  StrCpy $INSTDIR "${dir}"
  StrCpy $newDesktopLink "$INSTDIR\\desktop.lnk"
  StrCpy $newStartMenuLink "$INSTDIR\\menu.lnk"
  StrCpy $keepShortcuts "true"
  StrCpy $launchLink "$newStartMenuLink"
  \${IfNot} \${isUpdated}
    SetOutPath "$INSTDIR"
    CreateShortCut "$newDesktopLink" "$INSTDIR\\missing.exe"
    WinShell::SetLnkAUMI "$newDesktopLink" "\${APP_ID}"
    CreateShortCut "$newStartMenuLink" "$INSTDIR\\suira-dev.exe"
    WinShell::SetLnkAUMI "$newStartMenuLink" "\${APP_ID}"
    CreateShortCut "$INSTDIR\\foreign.lnk" "$INSTDIR\\other.exe"
    WinShell::SetLnkAUMI "$INSTDIR\\foreign.lnk" "com.other.app"
    SetErrorLevel 0
    Quit
  \${EndIf}
  !insertmacro suiraPrepareLaunch
  \${If} $launchLink != "$INSTDIR\\随序.exe"
    SetErrorLevel 3
    Quit
  \${EndIf}
  \${If} \${isForceRun}
    !insertmacro StartApp
  \${EndIf}
SectionEnd`);
  const desktop = path.join(dir, 'desktop.lnk'), menu = path.join(dir, 'menu.lnk');
  const update = ['--updated', '/S'];
  // A live wrong target is more dangerous than a dangling shortcut. Use
  // a harmless copy of the probe so an accidental launch is observable.
  fs.copyFileSync(exe, path.join(dir, 'suira-dev.exe'));
  assert.equal(run(fixture).status, 0);
  const originalDesktop = fs.readFileSync(desktop);
  assert.equal(run(fixture, [...update, '--no-desktop-shortcut']).status, 0);
  assert.deepEqual(fs.readFileSync(desktop), originalDesktop);
  assert.equal(run(fixture).status, 0);
  assert.equal(run(fixture, [...update, '--force-run']).status, 0);
  const check = run('powershell.exe', ['-NoProfile','-NonInteractive','-Command', `
    $ErrorActionPreference='Stop'
    $dir='${dir.replace(/'/g,"''")}'
    $shell=New-Object -ComObject WScript.Shell
    $folder=(New-Object -ComObject Shell.Application).NameSpace($dir)
    foreach($file in 'desktop.lnk','menu.lnk'){
      $link=$shell.CreateShortcut((Join-Path $dir $file))
      if($link.TargetPath -ne (Join-Path $dir '随序.exe') -or $link.WorkingDirectory -ne $dir -or $link.Arguments){throw "Stale $file $($link.TargetPath)"}
      if($folder.ParseName($file).ExtendedProperty('System.AppUserModel.ID') -ne 'com.suira.fixture'){throw 'Lost app ID'}
    }
    for($i=0;$i -lt 50 -and !(Test-Path (Join-Path $dir 'started.txt'));$i++){Start-Sleep -Milliseconds 100}
  `]);
  assert.equal(check.status, 0, check.stderr);
  const started = path.join(dir, 'started.txt');
  const command = fs.readFileSync(started, 'latin1').trim();
  assert.doesNotMatch(command, /suira-dev/i);
  assert.equal(command.split('--updated').length, 2);
  fs.unlinkSync(desktop);
  fs.renameSync(path.join(dir, 'foreign.lnk'), menu);
  const foreign = fs.readFileSync(menu);
  assert.equal(run(fixture, update).status, 0);
  assert.ok(!fs.existsSync(desktop));
  assert.deepEqual(fs.readFileSync(menu), foreign);
  fs.unlinkSync(asar);
  assert.equal(run(fixture, update).status, 2);
};
