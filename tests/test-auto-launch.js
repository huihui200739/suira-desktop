'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  splitWindowsCommandLine,
  readWindowsLoginItem,
  writeWindowsRunValue,
  deleteWindowsRunValue,
  deleteWindowsStartupApproval,
  restoreWindowsLoginItem,
  resolveLaunchExecPath,
  buildLoginItemPayload,
  createAutoLaunchController,
  createAutoLaunchCoordinator
} = require('../lib/auto-launch');
const { SuiraStore } = require('../lib/store');

const ROOT = path.resolve(__dirname, '..');
const APP_ID = 'com.suira.desktop';
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  FAIL  ${name} -> ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

/**
 * Simulates real Electron 45 Windows Registry login-item semantics:
 * - HKCU\Run and HKCU\StartupApproved\Run are keyed by `name` (default APP_ID).
 * - `openAtLogin` checks the FULL command line (path + ALL args including `--background`).
 * - `launchItems[].args` uses Chromium `base::CommandLine::GetArgs()`, which OMITS `--*` switches!
 * - `launchItems` is filtered by queried exe path (just like Electron 45's Windows implementation),
 *   so old-path portable entries do NOT appear in `launchItems` when queried with a new exe path.
 * - `readNamedEntry` simulates our read-only HKCU registry lookup by `name` (independent of exe path).
 */
function makeElectron45WinApp({
  isPackaged = false,
  rejectWrite = false,
  rejectDelete = false,
  throwOnRead = false,
  throwOnDirectRead = false,
  machineItems = []
} = {}) {
  const userRun = new Map(); // name -> { name, path, args }
  const userApproved = new Map(); // name -> boolean
  const setCalls = [];
  const norm = (p) => path.win32.normalize(String(p || '')).toLowerCase();
  const sameArgs = (a = [], b = []) => a.length === b.length && a.every((v, i) => String(v) === String(b[i]));
  // Mirror Chromium base::CommandLine::GetArgs(): strips --switch / /switch arguments
  const chromiumGetArgs = (args = []) => args.filter((a) => !/^--/.test(String(a || '')));

  let partialDelete = false;
  let deleteRunOnly = false;
  let failRunDeleteApprovedOnEnable = false;
  let runAllAccessDenied = false;
  return {
    isPackaged,
    userRun,
    userApproved,
    setCalls,
    setRejectWrite(flag) { rejectWrite = flag; },
    setRejectDelete(flag) { rejectDelete = flag; },
    setPartialDelete(flag) { partialDelete = flag; },
    setDeleteRunOnly(flag) { deleteRunOnly = flag; },
    setFailRunDeleteApprovedOnEnable(flag) { failRunDeleteApprovedOnEnable = flag; },
    setRunAllAccessDenied(flag) { runAllAccessDenied = flag; },
    setThrowOnRead(flag) { throwOnRead = flag; },
    setThrowOnDirectRead(flag) { throwOnDirectRead = flag; },
    disableInTaskManager(name = APP_ID) {
      if (userRun.has(name)) userApproved.set(name, false);
    },
    seedRawEntry(name, entryPath, args, approved = null) {
      userRun.set(name, { name, path: entryPath, args: [...args] });
      if (approved === null || approved === undefined) {
        userApproved.delete(name);
      } else {
        userApproved.set(name, Boolean(approved));
      }
    },
    readNamedEntry(name = APP_ID) {
      if (throwOnDirectRead) return { ok: false, error: 'direct registry read failed' };
      const entry = userRun.get(name);
      const approvedExists = userApproved.has(name);
      const approvedDisabled = approvedExists && userApproved.get(name) === false;
      if (!entry) {
        return {
          ok: true,
          exists: false,
          commandLine: '',
          path: '',
          args: [],
          approvedExists,
          approvedDisabled,
          disabledBySystem: false
        };
      }
      return {
        ok: true,
        exists: true,
        commandLine: `"${entry.path}"${entry.args.length ? ' ' + entry.args.join(' ') : ''}`,
        path: entry.path,
        args: [...entry.args],
        approvedExists,
        approvedDisabled,
        disabledBySystem: approvedDisabled
      };
    },
    setLoginItemSettings(opts = {}) {
      setCalls.push({ ...opts, args: Array.isArray(opts.args) ? [...opts.args] : undefined });
      const name = String(opts.name || APP_ID);
      if (opts.openAtLogin) {
        if (failRunDeleteApprovedOnEnable) {
          userApproved.delete(name);
          return;
        }
        if (rejectWrite) return;
        if (runAllAccessDenied) {
          // HKCU\Run denies KEY_ALL_ACCESS, while StartupApproved is writable.
          // Mirror real Electron 45 browser_win.cc: enabled:false writes disabled StartupApproved;
          // enabled:true deletes StartupApproved rather than writing an explicit 0x02 value.
          if (opts.enabled === false) {
            userApproved.set(name, false);
          } else {
            userApproved.delete(name);
          }
          return;
        }
        userRun.set(name, { name, path: String(opts.path || ''), args: Array.isArray(opts.args) ? [...opts.args] : [] });
        if (opts.enabled === false) {
          userApproved.set(name, false);
        } else {
          userApproved.delete(name);
        }
      } else {
        if (partialDelete || runAllAccessDenied) {
          // Simulate Electron 45 deleting StartupApproved first, then failing to delete Run!
          userApproved.delete(name);
          return;
        }
        if (deleteRunOnly) {
          // Simulate Run deleted while StartupApproved remains orphaned.
          userRun.delete(name);
          return;
        }
        if (rejectDelete) return;
        userRun.delete(name);
        userApproved.delete(name);
      }
    },
    getLoginItemSettings(opts = {}) {
      if (throwOnRead) throw new Error('registry read failed');
      if (runAllAccessDenied) {
        return { openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] };
      }
      const queryPath = norm(opts.path || '');
      const queryArgs = Array.isArray(opts.args) ? opts.args : [];
      const launchItems = [];
      for (const [name, entry] of userRun.entries()) {
        if (!queryPath || norm(entry.path) === queryPath) {
          launchItems.push({
            name,
            path: entry.path,
            args: chromiumGetArgs(entry.args),
            scope: 'user',
            enabled: userApproved.get(name) !== false
          });
        }
      }
      for (const m of machineItems) {
        if (!queryPath || norm(m.path) === queryPath) {
          launchItems.push({
            name: m.name,
            path: m.path,
            args: chromiumGetArgs(m.args || []),
            scope: 'machine',
            enabled: m.enabled !== false
          });
        }
      }
      let openAtLogin = false;
      for (const entry of userRun.values()) {
        if (norm(entry.path) === queryPath && sameArgs(entry.args, queryArgs)) openAtLogin = true;
      }
      for (const m of machineItems) {
        if (norm(m.path) === queryPath && sameArgs(m.args || [], queryArgs)) openAtLogin = true;
      }
      const executableWillLaunchAtLogin = launchItems.some(
        (it) => norm(it.path) === queryPath && it.enabled
      );
      return {
        openAtLogin,
        executableWillLaunchAtLogin,
        launchItems
      };
    }
  };
}

async function main() {
  console.log('\n== 开机自启（Auto-Launch）全量专项验证 ==');

  await test('1. [P1 回归] Electron 45 launchItems.args 省略 --background 时默认静默开启仍准确成功', () => {
    const fakeApp = makeElectron45WinApp({ isPackaged: true });
    // 验证模拟器的 launchItems.args 确实遵循 Chromium GetArgs() 省略 --background
    const ctrl = createAutoLaunchController({
      app: fakeApp,
      platform: 'win32',
      execPath: 'C:\\Suira\\Suira.exe',
      appRoot: ROOT,
      appId: APP_ID
    });
    const res = ctrl.apply({ enabled: true, silent: true });
    assert.equal(res.ok, true, '带 --background 开启自启必须成功，不得因 launchItems.args 省略开关而误报失败');
    assert.equal(res.enabled, true);
    const raw = fakeApp.getLoginItemSettings({ path: 'C:\\Suira\\Suira.exe', args: ['--background'] });
    assert.deepEqual(raw.launchItems[0].args, [], '确认模拟器确实模拟了 Electron 45 省略 --background 的行为');
    assert.equal(ctrl.status({ silent: true }).enabled, true);

    // 未打包开发态带空格目录：传入原始未二次加引号路径
    const devPayload = buildLoginItemPayload({
      platform: 'win32',
      isPackaged: false,
      execPath: 'C:\\suira-electron\\suira-dev.exe',
      appRoot: 'C:\\Users\\demo\\My App Dir',
      appId: APP_ID,
      enabled: true,
      silent: true
    });
    assert.deepEqual(devPayload.args, ['C:\\Users\\demo\\My App Dir', '--background']);
    assert.deepEqual(
      splitWindowsCommandLine('"C:\\Program Files\\Suira\\Suira.exe" "C:\\Users\\demo\\My App" --background'),
      ['C:\\Program Files\\Suira\\Suira.exe', 'C:\\Users\\demo\\My App', '--background']
    );
  });

  await test('2. [P1/P2 回归] 切换静默保留任务管理器禁用态，读失败时拒绝覆盖，写失败不删旧项', () => {
    const fakeApp = makeElectron45WinApp({ isPackaged: true });
    const ctrl = createAutoLaunchController({
      app: fakeApp,
      platform: 'win32',
      execPath: 'C:\\Suira\\Suira.exe',
      appRoot: ROOT,
      appId: APP_ID,
      readNamedEntry: (name) => fakeApp.readNamedEntry(name)
    });
    assert.equal(ctrl.apply({ enabled: true, silent: true }).ok, true);
    fakeApp.disableInTaskManager(APP_ID);

    // 切换静默前若读取失败：必须 fail closed，绝不按 enabled:true 覆盖任务管理器禁用态
    fakeApp.setThrowOnDirectRead(true);
    const blocked = ctrl.apply({ enabled: true, silent: false, preserveDisabled: true });
    assert.equal(blocked.ok, false);
    assert.equal(fakeApp.userApproved.get(APP_ID), false);
    assert.deepEqual(fakeApp.userRun.get(APP_ID).args, ['--background']);
    fakeApp.setThrowOnDirectRead(false);

    // 正常切换静默：保留任务管理器禁用态
    const toggled = ctrl.apply({ enabled: true, silent: false, preserveDisabled: true });
    assert.equal(toggled.ok, true);
    assert.equal(toggled.disabledBySystem, true);
    assert.equal(fakeApp.userApproved.get(APP_ID), false);
    assert.deepEqual(fakeApp.userRun.get(APP_ID).args, []);

    // 写入失败时旧项不丢失
    fakeApp.setRejectWrite(true);
    const failedWrite = ctrl.apply({ enabled: true, silent: true, preserveDisabled: true });
    assert.equal(failedWrite.ok, false);
    assert.ok(fakeApp.userRun.has(APP_ID));
    assert.deepEqual(fakeApp.userRun.get(APP_ID).args, []);
  });

  await test('3. [P2 回归] 便携版移动路径后仍能检出旧路径具名启动项的禁用态与拒绝删除，且不被机器级项掩盖', () => {
    const oldExe = 'D:\\Tools\\v1\\Suira-portable.exe';
    const newExe = 'D:\\Tools\\v2\\Suira-portable.exe';
    const fakeApp = makeElectron45WinApp({
      isPackaged: true,
      machineItems: [{ name: 'OtherMachineEntry', path: newExe, args: [], enabled: true }]
    });
    // 旧版本便携版曾写入并被用户在任务管理器中禁用
    fakeApp.seedRawEntry(APP_ID, oldExe, ['--background'], false);

    const ctrl = createAutoLaunchController({
      app: fakeApp,
      platform: 'win32',
      execPath: 'C:\\Users\\demo\\AppData\\Local\\Temp\\tmp123\\Suira.exe',
      env: { PORTABLE_EXECUTABLE_FILE: newExe },
      tmpDir: 'C:\\Users\\demo\\AppData\\Local\\Temp',
      appRoot: ROOT,
      appId: APP_ID,
      readNamedEntry: (name) => fakeApp.readNamedEntry(name)
    });
    assert.equal(ctrl.execPath, newExe);
    // Electron 按 newExe 查 launchItems 看不到旧路径，但 readNamedEntry 必须准确发现禁用态与旧路径漂移
    assert.equal(fakeApp.getLoginItemSettings({ path: newExe, args: ['--background'] }).launchItems.some((i) => i.scope === 'user'), false);
    const beforeSyncStatus = ctrl.status({ silent: true });
    assert.equal(beforeSyncStatus.disabledBySystem, true);
    assert.equal(beforeSyncStatus.pathMismatch, true);
    assert.match(beforeSyncStatus.notice, /旧程序路径/);

    // 便携版移动后 sync() 应在保留任务管理器禁用态（enabled: false）的前提下把 Run 更新到新路径，
    // 这样用户随后在任务管理器重新启用时就会直接运行新路径而非已移走的旧 exe
    const syncRes = ctrl.sync({ enabled: true, silent: true });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.disabledBySystem, true);
    assert.equal(fakeApp.userApproved.get(APP_ID), false, '便携版移动后 sync 不得重新启用已被任务管理器禁用的启动项');
    assert.equal(fakeApp.userRun.get(APP_ID)?.path, newExe, '便携版移动后 sync 应在保持禁用态下更新至新路径');
    // 路径已一致且仍处于禁用态时，再次 sync() 不应产生冗余写入
    const callsAfterSync = fakeApp.setCalls.length;
    const secondSync = ctrl.sync({ enabled: true, silent: true });
    assert.equal(secondSync.ok, true);
    assert.equal(secondSync.skipped, true);
    assert.equal(fakeApp.setCalls.length, callsAfterSync);

    // 若由于未同步或写入失败导致旧路径仍留存，且用户在任务管理器重新启用了它，status() 必须继续提示旧程序路径而非静默消失
    fakeApp.seedRawEntry(APP_ID, oldExe, ['--background'], null);
    const staleEnabledStatus = ctrl.status({ silent: true });
    assert.equal(staleEnabledStatus.disabledBySystem, false);
    assert.equal(staleEnabledStatus.pathMismatch, true);
    assert.match(staleEnabledStatus.notice, /旧程序路径/);

    // 删除旧路径启动项被拒绝时，关闭必须报失败，不得误报成功
    fakeApp.seedRawEntry(APP_ID, oldExe, ['--background'], false);
    fakeApp.setRejectDelete(true);
    const failOff = ctrl.apply({ enabled: false, silent: true });
    assert.equal(failOff.ok, false);
    assert.match(failOff.error, /未能移除系统开机启动项/);
    fakeApp.setRejectDelete(false);

    // 裸临时目录无 PORTABLE_EXECUTABLE_FILE 时拒绝注册
    const tempCtrl = createAutoLaunchController({
      app: makeElectron45WinApp({ isPackaged: true }),
      platform: 'win32',
      execPath: 'C:\\Users\\demo\\AppData\\Local\\Temp\\tmp123\\Suira.exe',
      env: {},
      tmpDir: 'C:\\Users\\demo\\AppData\\Local\\Temp'
    });
    assert.equal(tempCtrl.supported, false);
    assert.equal(tempCtrl.apply({ enabled: true }).ok, false);
  });

  await test('4. [P2 回归] 协调器串行化、精确快照回滚（含旧参数/旧路径与关闭后回读失败恢复）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-autolaunch-'));
    try {
      const storePath = path.join(tmp, 'store.json');
      const store = new SuiraStore(storePath);
      const fakeApp = makeElectron45WinApp({ isPackaged: true });
      const ctrl = createAutoLaunchController({
        app: fakeApp,
        platform: 'win32',
        execPath: 'C:\\Suira\\Suira.exe',
        appRoot: ROOT,
        appId: APP_ID,
        readNamedEntry: (name) => fakeApp.readNamedEntry(name)
      });
      const origSave = store.save.bind(store);
      let saveDelayMs = 20;
      let failNextSave = false;
      store.save = async () => {
        if (saveDelayMs > 0) await new Promise((r) => setTimeout(r, saveDelayMs));
        if (failNextSave) throw new Error('ENOSPC disk full');
        return origSave();
      };
      const coordinator = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => store,
        getPublicSettings: () => ({
          ...store.getSettings(),
          autoLaunchStatus: ctrl.status({ silent: store.getSettings().launchAtLoginSilent !== false })
        }),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });

      // 并发：托盘开启 + 设置页关闭静默 -> 串行一致
      const [r1, r2] = await Promise.all([
        coordinator.update({ launchAtLogin: true }),
        coordinator.update({ launchAtLoginSilent: false })
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(store.getSettings().launchAtLogin, true);
      assert.equal(store.getSettings().launchAtLoginSilent, false);
      assert.deepEqual(fakeApp.userRun.get(APP_ID).args, []);

      // 场景 A：系统实际注册项带旧路径与 --background 且被禁用，本地偏好为不静默；
      // 触发关闭且在 Phase 3 提交落盘失败 -> 必须按真实 pre-write OS 快照回滚（保留旧路径、--background 与禁用态！）
      fakeApp.seedRawEntry(APP_ID, 'D:\\Old\\Suira.exe', ['--background'], false);
      const prevSaveA = store.save;
      let aSaveCount = 0;
      store.save = async () => {
        aSaveCount += 1;
        // 第 1 次是 Phase 1 写 WAL，第 2 次是 Phase 3 提交落盘失败
        if (aSaveCount === 2) throw new Error('ENOSPC commit fail');
        return origSave();
      };
      const failOff = await coordinator.update({ launchAtLogin: false });
      store.save = prevSaveA;
      assert.equal(failOff.ok, false);
      assert.equal(store.getSettings().launchAtLogin, true);
      assert.equal(store.getSettings().launchAtLoginTx, null, 'OS 成功回滚后应清除 WAL');
      assert.equal(fakeApp.userRun.get(APP_ID).path, 'D:\\Old\\Suira.exe', '回滚应恢复真实旧路径');
      assert.deepEqual(fakeApp.userRun.get(APP_ID).args, ['--background'], '回滚应恢复真实旧参数而非按偏好猜测');
      assert.equal(fakeApp.userApproved.get(APP_ID), false, '回滚应保留真实任务管理器禁用态');

      // 场景 B：关闭删除已执行，但紧接着原生回读失败 -> 协调器应尝试恢复原启动项，避免磁盘仍开启而系统被删空
      const origReadNamed = fakeApp.readNamedEntry.bind(fakeApp);
      let readCalls = 0;
      fakeApp.readNamedEntry = (name) => {
        readCalls += 1;
        // 第 1 次是写入前 snapshot，第 2 次是 apply 后的回读验证
        if (readCalls === 2) {
          return { ok: false, error: 'transient direct readback error' };
        }
        return origReadNamed(name);
      };
      const readbackErr = await coordinator.update({ launchAtLogin: false });
      fakeApp.readNamedEntry = origReadNamed;
      assert.equal(readbackErr.ok, false);
      assert.equal(store.getSettings().launchAtLogin, true, '验证失败时本地设置保持开启');
      assert.ok(fakeApp.userRun.has(APP_ID), '删除后回读失败时应恢复原启动项保持一致');
      assert.equal(fakeApp.userRun.get(APP_ID).path, 'D:\\Old\\Suira.exe');

      // 场景 C：[P2 回归] 部分删除失败（StartupApproved 已删、Run 保留）-> 协调器必须自动恢复任务管理器禁用态
      fakeApp.seedRawEntry(APP_ID, 'D:\\Old\\Suira.exe', ['--background'], false);
      fakeApp.setPartialDelete(true);
      const partialFail = await coordinator.update({ launchAtLogin: false });
      fakeApp.setPartialDelete(false);
      assert.equal(partialFail.ok, false);
      assert.equal(store.getSettings().launchAtLogin, true);
      assert.ok(fakeApp.userRun.has(APP_ID));
      assert.equal(fakeApp.userApproved.get(APP_ID), false, '部分删除失败后必须自动恢复任务管理器禁用态，不能让启动项悄悄恢复可运行');

      // 场景 D：[P2 回归] 若恢复本身也失败，错误信息应显式告知恢复失败
      fakeApp.seedRawEntry(APP_ID, 'D:\\Old\\Suira.exe', ['--background'], false);
      fakeApp.setPartialDelete(true);
      fakeApp.setRejectWrite(true);
      const partialAndRestoreFail = await coordinator.update({ launchAtLogin: false });
      fakeApp.setPartialDelete(false);
      fakeApp.setRejectWrite(false);
      assert.equal(partialAndRestoreFail.ok, false);
      assert.match(partialAndRestoreFail.error, /自动恢复失败/);

      // 场景 E：[P2 回归] 生产配置了原生读取器但读取器加载失败返回 null -> 写入前必须 fail closed，不得误报关闭成功
      const brokenReaderCtrl = createAutoLaunchController({
        app: fakeApp,
        platform: 'win32',
        execPath: 'D:\\New\\Suira.exe',
        appRoot: ROOT,
        appId: APP_ID,
        readNamedEntry: () => null
      });
      const brokenCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => brokenReaderCtrl,
        getStore: () => store,
        getPublicSettings: () => store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      fakeApp.seedRawEntry(APP_ID, 'D:\\Old\\Suira.exe', ['--background'], true);
      fakeApp.setRejectDelete(true);
      const callsBeforeBroken = fakeApp.setCalls.length;
      const brokenRes = await brokenCoord.update({ launchAtLogin: false });
      fakeApp.setRejectDelete(false);
      assert.equal(brokenRes.ok, false);
      assert.equal(fakeApp.setCalls.length, callsBeforeBroken, '原生读取器不可用时应在写入前停止');
      assert.equal(store.getSettings().launchAtLogin, true, '不得误保存已关闭');

      // 场景 F：[P2 回归] 关闭时仅删掉 Run、遗留 StartupApproved -> 必须报关闭失败并自动恢复 Run
      fakeApp.seedRawEntry(APP_ID, 'D:\\Old\\Suira.exe', ['--background'], false);
      fakeApp.setDeleteRunOnly(true);
      const runOnlyOff = await coordinator.update({ launchAtLogin: false });
      fakeApp.setDeleteRunOnly(false);
      assert.equal(runOnlyOff.ok, false, '遗留 StartupApproved 时不得误报关闭成功');
      assert.doesNotMatch(runOnlyOff.error, /自动恢复失败/);
      assert.equal(store.getSettings().launchAtLogin, true);
      assert.equal(fakeApp.userRun.get(APP_ID)?.path, 'D:\\Old\\Suira.exe', '应自动恢复被单边删掉的 Run 项');
      assert.equal(fakeApp.userApproved.get(APP_ID), false);

      // 场景 G：[P2 回归] Run 原本不存在但存在孤立 StartupApproved(disabled)：
      // 1) 状态提示必须说明启动项缺失并提供应用内恢复路径，而不是误导用户去任务管理器启用不存在的条目；
      // 2) 持续落盘失败（连续 ENOSPC）时不得先清掉孤立禁用审批项，重新从磁盘加载 store 后 sync() 仍跳过；
      // 3) 落盘成功但开启写 Run 失败且删掉 StartupApproved -> 必须提示恢复失败并重置本地为关闭，防止下次 sync() 悄悄创建可运行 Run
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      fakeApp.userApproved.set(APP_ID, false);
      const orphanStatus = ctrl.status({ silent: true });
      assert.equal(orphanStatus.orphanedDisabled, true);
      assert.equal(orphanStatus.disabledBySystem, false);
      assert.match(orphanStatus.notice, /已缺失/);
      assert.match(orphanStatus.notice, /先关闭再重新开启/);
      assert.doesNotMatch(orphanStatus.notice, /请到任务管理器重新启用/);
      const prevSaveG = store.save;
      let enospcCount = 0;
      store.save = async () => {
        enospcCount += 1;
        throw new Error(`ENOSPC persistent #${enospcCount}`);
      };
      const callsBeforePersistentEnospc = fakeApp.setCalls.length;
      const persistentEnospcRes = await coordinator.update({ launchAtLogin: true });
      store.save = prevSaveG;
      assert.equal(persistentEnospcRes.ok, false);
      assert.equal(fakeApp.setCalls.length, callsBeforePersistentEnospc, '持续落盘失败时绝不得先修改或删除孤立禁用审批项');
      assert.equal(fakeApp.userApproved.get(APP_ID), false, '孤立禁用审批项必须保持完好');
      const reloadedStore = new SuiraStore(storePath);
      assert.equal(reloadedStore.getSettings().launchAtLogin, true);
      const reloadedCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => reloadedStore,
        getPublicSettings: () => reloadedStore.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const syncAfterPersistentEnospc = await reloadedCoord.sync();
      assert.equal(syncAfterPersistentEnospc.ok, true);
      assert.equal(syncAfterPersistentEnospc.skipped, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false, '重新加载磁盘配置后 sync() 仍必须尊重原禁用态，不得创建可运行 Run');
      // 3) 首次落盘成功，但写入 Run 失败且删除了孤立禁用审批项，同时后续磁盘完全不可写（ENOSPC）->
      //    由于写注册表前已先将本地检查点落盘为 false，重新从磁盘加载 store 后仍为关闭，sync() 绝不创建可运行 Run
      let g3SaveCount = 0;
      store.save = async () => {
        g3SaveCount += 1;
        if (g3SaveCount >= 2) throw new Error('ENOSPC after checkpoint');
        return origSave();
      };
      fakeApp.setFailRunDeleteApprovedOnEnable(true);
      const orphanEnableFail = await coordinator.update({ launchAtLogin: true });
      fakeApp.setFailRunDeleteApprovedOnEnable(false);
      store.save = prevSaveG;
      assert.equal(orphanEnableFail.ok, false);
      assert.match(orphanEnableFail.error, /自动恢复失败/, '孤立 StartupApproved 被破坏且无法通过登录项接口重建时应显式提示恢复失败');
      const reloadedAfterG3 = new SuiraStore(storePath);
      assert.ok(reloadedAfterG3.getSettings().launchAtLoginTx, '回滚清理落盘遇到 ENOSPC 时必须保留 WAL 日志供重启恢复');
      const reloadedCoordG3 = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => reloadedAfterG3,
        getPublicSettings: () => reloadedAfterG3.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const syncAfterOrphanG = await reloadedCoordG3.sync();
      assert.equal(syncAfterOrphanG.ok, true);
      assert.equal(syncAfterOrphanG.recovered, true, '重启后应通过 WAL 将丢失孤立禁用项的事务收敛为关闭');
      assert.equal(reloadedAfterG3.getSettings().launchAtLogin, false);
      assert.equal(reloadedAfterG3.getSettings().launchAtLoginTx, null);
      assert.equal(fakeApp.userRun.has(APP_ID), false, '重启后从磁盘加载配置执行 sync() 不得重建可运行的 Run 项');
      // 4) [P2 回归] WAL 落盘后 apply() 写入了 Run，但在最终落盘前进程崩溃退出 ->
      //    重启后重新加载磁盘配置执行 sync()，必须依据 launchAtLoginTx 自动清理未提交的 Run 项并清 WAL
      assert.equal((await coordinator.update({ launchAtLogin: true })).ok, true);
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      fakeApp.userApproved.set(APP_ID, false);
      const crashStore = new SuiraStore(storePath);
      const crashOrigSave = crashStore.save.bind(crashStore);
      let g4SaveCount = 0;
      let crashReachedFinalSave = false;
      crashStore.save = async () => {
        g4SaveCount += 1;
        if (g4SaveCount === 1) return crashOrigSave();
        crashReachedFinalSave = true;
        // 模拟进程在最终落盘前突然退出（未完成写盘也不执行内存回滚）
        return new Promise(() => {});
      };
      const crashInFlightCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => crashStore,
        getPublicSettings: () => crashStore.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void crashInFlightCoord.update({ launchAtLogin: true });
      for (let i = 0; i < 40 && !crashReachedFinalSave; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(crashReachedFinalSave, true, '应已到达最终落盘前的崩溃窗口');
      assert.equal(fakeApp.userRun.has(APP_ID), true, '崩溃前 Run 已写入');
      const crashedDiskStore = new SuiraStore(storePath);
      assert.ok(crashedDiskStore.getSettings().launchAtLoginTx, '崩溃前 WAL 必须已落盘');
      const crashedCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => crashedDiskStore,
        getPublicSettings: () => crashedDiskStore.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const recoverRes = await crashedCoord.sync();
      assert.equal(recoverRes.ok, true);
      assert.equal(recoverRes.recovered, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false, '重启恢复 sync() 必须清除未完成提交遗留的 Run 项');
      assert.equal(crashedDiskStore.getSettings().launchAtLogin, false);
      assert.equal(crashedDiskStore.getSettings().launchAtLoginTx, null);
      await store.updateSettings({ launchAtLogin: true, launchAtLoginTx: null });
      const freshCoord = coordinator;

      // 场景 H：[P2 回归] Windows 允许 KEY_QUERY_VALUE 读 Run 但拒绝 Electron 以 KEY_ALL_ACCESS 打开 Run -> 恢复禁用态应成功且不误报恢复失败
      fakeApp.seedRawEntry(APP_ID, 'D:\\Old\\Suira.exe', ['--background'], false);
      fakeApp.setRunAllAccessDenied(true);
      const aclPartialOff = await freshCoord.update({ launchAtLogin: false });
      fakeApp.setRunAllAccessDenied(false);
      assert.equal(aclPartialOff.ok, false);
      assert.doesNotMatch(aclPartialOff.error, /自动恢复失败/, '原生 KEY_QUERY_VALUE 已证实路径/参数/禁用态均恢复时不得误报自动恢复失败');
      assert.equal(fakeApp.userApproved.get(APP_ID), false, '任务管理器禁用态已真实恢复');

      // 场景 I：[P2 回归] 参数大小写变化（--BACKGROUND -> --background）后回读失败 -> 协调器必须识别变化并精确恢复 --BACKGROUND
      fakeApp.seedRawEntry(APP_ID, 'C:\\Suira\\Suira.exe', ['--BACKGROUND'], null);
      let caseReadCalls = 0;
      fakeApp.readNamedEntry = (name) => {
        caseReadCalls += 1;
        // 第 1 次 pre-write snapshot，第 2 次 apply 后回读失败，第 3 次 afterFail snapshot，第 4 次 restore 后回读成功
        if (caseReadCalls === 2) return { ok: false, error: 'post-write readback failed' };
        return origReadNamed(name);
      };
      const caseFail = await freshCoord.update({ launchAtLogin: true, launchAtLoginSilent: true });
      fakeApp.readNamedEntry = origReadNamed;
      assert.equal(caseFail.ok, false);
      assert.doesNotMatch(caseFail.error, /自动恢复失败/);
      assert.deepEqual(fakeApp.userRun.get(APP_ID)?.args, ['--BACKGROUND'], '快照对比必须区分参数大小写，失败后精确恢复 --BACKGROUND');

      // 场景 J：[P2 回归] 原先无 Run 仅有孤立 StartupApproved，开启写入 Run 成功后 Phase 3 落盘失败 -> 必须先删除新写入的 Run 防止自启，同时如实报告审批项未能完全回滚
      const cleanOff = await freshCoord.update({ launchAtLogin: false });
      assert.equal(cleanOff.ok, true);
      assert.equal(store.getSettings().launchAtLogin, false);
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      fakeApp.userApproved.set(APP_ID, false);
      const prevSaveJ = store.save;
      let jSaveCount = 0;
      store.save = async () => {
        jSaveCount += 1;
        if (jSaveCount === 2) throw new Error('ENOSPC commit fail J');
        return origSave();
      };
      const orphanSaveFail = await freshCoord.update({ launchAtLogin: true });
      store.save = prevSaveJ;
      assert.equal(orphanSaveFail.ok, false);
      assert.equal(store.getSettings().launchAtLogin, false, '本地配置保持关闭');
      assert.equal(fakeApp.userRun.has(APP_ID), false, '保存失败回滚时必须删除新写入的 Run 项，绝不能让应用在本地显示关闭时仍开机启动');
      assert.match(orphanSaveFail.error, /回滚失败/, '原有的孤立 StartupApproved 无法通过登录项接口重建时应如实提示');

      // 场景 K：[P2 回归] 原先同时有 Run 与显式启用(0x02)的 StartupApproved，关闭时审批项被删而 Run 删除失败 -> Electron 45 enabled:true 不会重建审批项，restore() 必须校验 approvedExists 并报告恢复不完整
      fakeApp.seedRawEntry(APP_ID, 'D:\\Old\\Suira.exe', ['--background'], true);
      fakeApp.setRunAllAccessDenied(true);
      const lostApprovedOff = await freshCoord.update({ launchAtLogin: false });
      fakeApp.setRunAllAccessDenied(false);
      assert.equal(lostApprovedOff.ok, false);
      assert.equal(fakeApp.userApproved.has(APP_ID), false);
      assert.match(lostApprovedOff.error, /自动恢复失败/, '原有启用态 StartupApproved 丢失且 Electron 接口无法重建时不得误报恢复成功');

      // 场景 L：[P2 回归] 托盘先开启成功、设置页并发开启落盘失败 -> 失败返回必须携带最新真实 settings（launchAtLogin: true），不得被覆盖为 false
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      let saveAttempt = 0;
      const prevSave = store.save;
      store.save = async () => {
        saveAttempt += 1;
        // trayOn 占用第 1、2 次写盘（WAL + 提交），uiOnFail 在第 4 次提交落盘失败
        if (saveAttempt === 4) throw new Error('second update commit save failed');
        return origSave();
      };
      const [trayOn, uiOnFail] = await Promise.all([
        freshCoord.update({ launchAtLogin: true }),
        freshCoord.update({ launchAtLogin: true })
      ]);
      store.save = prevSave;
      assert.equal(trayOn.ok, true);
      assert.equal(uiOnFail.ok, false);
      assert.equal(uiOnFail.settings?.launchAtLogin, true, '并发后续落盘失败时应返回最新权威 settings（已开启）');
      assert.equal(store.getSettings().launchAtLogin, true);

      // 场景 M：[P2 回归] 启动同步 sync() 尊重孤立禁用审批项，并在部分失败时执行恢复与上报告警
      const syncErrors = [];
      const syncBroadcasts = [];
      const syncCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => store,
        getPublicSettings: () => ({
          ...store.getSettings(),
          autoLaunchStatus: {
            ...ctrl.status({ silent: store.getSettings().launchAtLoginSilent !== false }),
            syncError: syncCoord.getLastSyncError()
          }
        }),
        broadcast: (ch, payload) => syncBroadcasts.push({ ch, payload }),
        refreshTrayMenu: () => {},
        onSyncError: (msg) => syncErrors.push(msg)
      });
      // M1：仅存在孤立禁用 StartupApproved 时，sync() 不得写入或清除该禁用审批项
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      fakeApp.userApproved.set(APP_ID, false);
      const callsBeforeOrphanSync = fakeApp.setCalls.length;
      const orphanDisabledSync = await syncCoord.sync();
      assert.equal(orphanDisabledSync.ok, true);
      assert.equal(orphanDisabledSync.skipped, true);
      assert.equal(orphanDisabledSync.disabledBySystem, true);
      assert.equal(fakeApp.setCalls.length, callsBeforeOrphanSync, '存在孤立禁用审批项时 sync() 不得调用写入清除禁用记录');
      assert.equal(fakeApp.userApproved.get(APP_ID), false, '孤立禁用审批项必须保留');
      assert.equal(syncErrors.length, 0);

      // M2：存在孤立启用审批项时，sync() 写 Run 失败且清掉审批项 -> 必须尝试恢复、报告恢复失败并触发 onSyncError + 广播
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      fakeApp.userApproved.set(APP_ID, true);
      fakeApp.setFailRunDeleteApprovedOnEnable(true);
      const syncFail = await syncCoord.sync();
      fakeApp.setFailRunDeleteApprovedOnEnable(false);
      assert.equal(syncFail.ok, false);
      assert.match(syncFail.error, /自动恢复失败/);
      assert.equal(syncErrors.length, 1, '启动同步失败必须通知主进程上层提示');
      assert.ok(syncCoord.getLastSyncError().includes('自动恢复失败'));
      assert.ok(syncBroadcasts.some((e) => e.ch === 'settings:changed' && e.payload.autoLaunchStatus.syncError));

      // 场景 N：[P2 回归] 仅有孤立禁用 StartupApproved 时：
      // 1) 切换静默无论保存成败都不写注册表；2) 关闭自启保存失败时也不先删孤立禁用记录，避免下次 sync() 悄悄启用
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      fakeApp.userApproved.set(APP_ID, false);
      const callsBeforeN = fakeApp.setCalls.length;
      const prevSaveN = store.save;
      store.save = async () => { throw new Error('silent save failed'); };
      const silentSaveFail = await syncCoord.update({ launchAtLoginSilent: false });
      const offOrphanSaveFail = await syncCoord.update({ launchAtLogin: false });
      store.save = prevSaveN;
      assert.equal(silentSaveFail.ok, false);
      assert.equal(offOrphanSaveFail.ok, false);
      assert.equal(fakeApp.setCalls.length, callsBeforeN, '仅有孤立禁用审批项时保存失败前绝不得破坏孤立禁用记录');
      assert.equal(fakeApp.userRun.has(APP_ID), false);
      assert.equal(fakeApp.userApproved.get(APP_ID), false, '保存失败后孤立禁用审批项必须完整保留');
      assert.equal(store.getSettings().launchAtLogin, true);
      const nextSyncAfterN = await syncCoord.sync();
      assert.equal(nextSyncAfterN.ok, true);
      assert.equal(nextSyncAfterN.skipped, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false, '下次启动同步不得因保存失败而重新启用被系统禁用的自启');
      const silentOnOrphanDisabled = await syncCoord.update({ launchAtLoginSilent: false });
      assert.equal(silentOnOrphanDisabled.ok, true);
      assert.equal(fakeApp.userApproved.get(APP_ID), false, '保存成功后孤立禁用审批项仍保持禁用');
      assert.equal(fakeApp.userRun.has(APP_ID), false);

      // 3) 关闭孤立禁用审批项：删除已被系统拒绝（记录完好）时回滚本地为开启；删除已执行但回读失败时保留本地关闭，避免下次 sync() 重新启用
      fakeApp.setRejectDelete(true);
      const offOrphanRejected = await syncCoord.update({ launchAtLogin: false });
      fakeApp.setRejectDelete(false);
      assert.equal(offOrphanRejected.ok, false);
      assert.equal(store.getSettings().launchAtLogin, true, '孤立禁用记录仍完好时应回滚本地配置为开启');
      assert.equal(fakeApp.userApproved.get(APP_ID), false);

      let orphanReadCount = 0;
      fakeApp.readNamedEntry = (name) => {
        orphanReadCount += 1;
        // 第 1 次 pre-write snapshot 成功，第 2 次 apply 后回读失败（此时 delete 已删掉孤立禁用项）
        if (orphanReadCount === 2) return { ok: false, error: 'post-delete orphan readback failed' };
        return origReadNamed(name);
      };
      const offOrphanReadbackFail = await syncCoord.update({ launchAtLogin: false });
      fakeApp.readNamedEntry = origReadNamed;
      assert.equal(offOrphanReadbackFail.ok, false);
      assert.match(offOrphanReadbackFail.error, /重置为关闭/);
      assert.equal(store.getSettings().launchAtLogin, false, '孤立禁用项已被删除且回读失败时必须保留本地关闭，不得回滚成开启');
      const syncAfterOrphanReadbackFail = await syncCoord.sync();
      assert.equal(syncAfterOrphanReadbackFail.ok, true);
      assert.equal(syncAfterOrphanReadbackFail.skipped, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false, '重启后 sync() 不得重建可运行的 Run 项');
      // 恢复 store.launchAtLogin 为 true 供后续场景 O 继续测试
      assert.equal((await syncCoord.update({ launchAtLogin: true })).ok, true);

      // 场景 O：[P2 回归] 托盘保存失败回滚后必须广播 settings:changed，避免保存期间读取过内存临时态的设置页长期停留在错误状态
      const offRes = await syncCoord.update({ launchAtLogin: false });
      assert.equal(offRes.ok, true);
      syncBroadcasts.length = 0;
      let observedInFlight = null;
      let oSaveCount = 0;
      const prevSaveO = store.save;
      store.save = async () => {
        oSaveCount += 1;
        if (oSaveCount === 2) {
          // 第 2 次是 Phase 3 提交落盘：模拟落盘期间设置页调用 settings:get 读到了临时写入内存的 launchAtLogin: true
          observedInFlight = store.getSettings().launchAtLogin;
          throw new Error('disk write failed on tray toggle');
        }
        return origSave();
      };
      const traySaveFail = await syncCoord.update({ launchAtLogin: true });
      store.save = prevSaveO;
      assert.equal(observedInFlight, true);
      assert.equal(traySaveFail.ok, false);
      assert.equal(store.getSettings().launchAtLogin, false);
      assert.ok(
        syncBroadcasts.some((e) => e.ch === 'settings:changed' && e.payload.launchAtLogin === false),
        '保存失败回滚后必须广播回滚后的 settings:changed 同步所有打开的窗口'
      );

      // 场景 P：[Round 15 4 项 P2 全覆盖] 统一 WAL 事务崩溃与延迟恢复矩阵
      // P1：首次开启写入 Run 后、Phase 3 保存前进程崩溃 -> 重启 sync() 必须清除未提交 Run，绝不留可运行自启项
      await store.updateSettings({ launchAtLogin: false, launchAtLoginTx: null });
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      const p1Store = new SuiraStore(storePath);
      const p1OrigSave = p1Store.save.bind(p1Store);
      let p1Saves = 0;
      let p1Crashed = false;
      p1Store.save = async () => {
        p1Saves += 1;
        if (p1Saves === 1) return p1OrigSave();
        p1Crashed = true;
        return new Promise(() => {});
      };
      const p1Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => p1Store,
        getPublicSettings: () => p1Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void p1Coord.update({ launchAtLogin: true });
      for (let i = 0; i < 40 && !p1Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(p1Crashed, true);
      assert.equal(fakeApp.userRun.has(APP_ID), true);
      const p1Disk = new SuiraStore(storePath);
      assert.equal(p1Disk.getSettings().launchAtLogin, false);
      assert.ok(p1Disk.getSettings().launchAtLoginTx);
      const p1RecoverCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => p1Disk,
        getPublicSettings: () => p1Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const p1Rec = await p1RecoverCoord.sync();
      assert.equal(p1Rec.ok, true);
      assert.equal(p1Rec.recovered, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false, 'P1：首次开启崩溃后重启必须清除未提交的 Run');
      assert.equal(p1Disk.getSettings().launchAtLogin, false);
      assert.equal(p1Disk.getSettings().launchAtLoginTx, null);

      // P2：任务管理器已禁用项执行关闭，删除 Run+Approved 后、Phase 3 保存前崩溃 -> 重启 sync() 必须前滚为关闭，绝不重建可运行 Run
      await p1Disk.updateSettings({ launchAtLogin: true, launchAtLoginTx: null });
      fakeApp.seedRawEntry(APP_ID, 'C:\\Suira\\Suira.exe', ['--background'], false);
      const p2Store = new SuiraStore(storePath);
      const p2OrigSave = p2Store.save.bind(p2Store);
      let p2Saves = 0;
      let p2Crashed = false;
      p2Store.save = async () => {
        p2Saves += 1;
        if (p2Saves === 1) return p2OrigSave();
        p2Crashed = true;
        return new Promise(() => {});
      };
      const p2Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => p2Store,
        getPublicSettings: () => p2Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void p2Coord.update({ launchAtLogin: false });
      for (let i = 0; i < 40 && !p2Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(p2Crashed, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false);
      const p2Disk = new SuiraStore(storePath);
      assert.equal(p2Disk.getSettings().launchAtLogin, true);
      assert.ok(p2Disk.getSettings().launchAtLoginTx);
      const p2RecoverCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => p2Disk,
        getPublicSettings: () => p2Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const p2Rec = await p2RecoverCoord.sync();
      assert.equal(p2Rec.ok, true);
      assert.equal(p2Rec.recovered, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false, 'P2：禁用项关闭中断后重启绝不得重建可运行 Run');
      assert.equal(p2Disk.getSettings().launchAtLogin, false);
      assert.equal(p2Disk.getSettings().launchAtLoginTx, null);

      // P3：开启已写 Run、随后回读失败且回滚也删不掉 Run -> 必须保留 WAL，待权限恢复后重启 sync() 自动清理 Run 并清 WAL
      await p2Disk.updateSettings({ launchAtLogin: false, launchAtLoginTx: null });
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      let p3Reads = 0;
      fakeApp.readNamedEntry = (name) => {
        p3Reads += 1;
        if (p3Reads === 2) return { ok: false, error: 'post-enable readback failed' };
        return origReadNamed(name);
      };
      fakeApp.setRejectDelete(true);
      const p3Res = await p2RecoverCoord.update({ launchAtLogin: true });
      fakeApp.readNamedEntry = origReadNamed;
      fakeApp.setRejectDelete(false);
      assert.equal(p3Res.ok, false);
      assert.equal(fakeApp.userRun.has(APP_ID), true, '回滚删除失败时 Run 暂时残留');
      const p3Disk = new SuiraStore(storePath);
      assert.ok(p3Disk.getSettings().launchAtLoginTx, 'P3：回滚删除失败后不得清除 WAL 恢复标记');
      const p3RecoverCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => p3Disk,
        getPublicSettings: () => p3Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const p3Rec = await p3RecoverCoord.sync();
      assert.equal(p3Rec.ok, true);
      assert.equal(p3Rec.recovered, true);
      assert.equal(fakeApp.userRun.has(APP_ID), false, 'P3：权限恢复后重启 sync() 必须自动清理残留 Run');
      assert.equal(p3Disk.getSettings().launchAtLoginTx, null);

      // P4：只写入 WAL 就崩溃（尚未修改注册表）-> 重启 sync() 看到 OS 仍等于 prevSnap，必须零写入直接清 WAL，完整保留原孤立禁用记录
      await p3Disk.updateSettings({
        launchAtLogin: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          targetEnabled: true,
          targetSilent: true,
          prevSnap: {
            ok: true,
            exists: false,
            silentVariant: null,
            approvedExists: true,
            approvedDisabled: true,
            disabledBySystem: false,
            requiresApproval: false,
            rawPath: null,
            rawArgs: null
          }
        }
      });
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      fakeApp.userApproved.set(APP_ID, false);
      const p4CallsBefore = fakeApp.setCalls.length;
      const p4Disk = new SuiraStore(storePath);
      const p4RecoverCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => p4Disk,
        getPublicSettings: () => p4Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const p4Rec = await p4RecoverCoord.sync();
      assert.equal(p4Rec.ok, true);
      assert.equal(p4Rec.recovered, true);
      assert.equal(fakeApp.setCalls.length, p4CallsBefore, 'P4：未修改注册表就崩溃时恢复不得执行任何注册表写/删操作');
      assert.equal(fakeApp.userApproved.get(APP_ID), false, 'P4：原有孤立禁用记录必须完整保留');
      assert.equal(p4Disk.getSettings().launchAtLoginTx, null);

      // 场景 Q：[Round 16 4 项 P2 全覆盖]
      // Q1：未恢复事务存在时，用户重试开启不得用残留 Run 覆盖原 WAL
      await p4Disk.updateSettings({ launchAtLogin: false, launchAtLoginTx: null });
      fakeApp.userRun.clear();
      fakeApp.userApproved.clear();
      let q1Reads = 0;
      fakeApp.readNamedEntry = (name) => {
        q1Reads += 1;
        if (q1Reads === 2) return { ok: false, error: 'q1 post-write readback fail' };
        return origReadNamed(name);
      };
      fakeApp.setRejectDelete(true);
      const q1First = await p4RecoverCoord.update({ launchAtLogin: true });
      fakeApp.readNamedEntry = origReadNamed;
      assert.equal(q1First.ok, false);
      assert.equal(p4Disk.getSettings().launchAtLoginTx?.prevSnap?.exists, false, 'Q1：首次失败保留 prevSnap.exists=false 的 WAL');
      // 权限仍未恢复时重试开启 -> 必须先尝试恢复原事务并失败退出，绝不能把残留 Run 覆盖为新 prevSnap 后清空 WAL
      const q1RetryBlocked = await p4RecoverCoord.update({ launchAtLogin: true });
      assert.equal(q1RetryBlocked.ok, false);
      assert.match(q1RetryBlocked.error, /尚未恢复/);
      assert.equal(p4Disk.getSettings().launchAtLoginTx?.prevSnap?.exists, false, 'Q1：重试不得覆盖未恢复的原 WAL');
      // 权限恢复后重试开启 -> 先自动恢复旧事务再正常开启成功
      fakeApp.setRejectDelete(false);
      const q1RetryOk = await p4RecoverCoord.update({ launchAtLogin: true });
      assert.equal(q1RetryOk.ok, true);
      assert.equal(p4Disk.getSettings().launchAtLoginTx, null);

      // Q2：Windows 关闭任务管理器已禁用项时，deleteRunValue 必须先删 Run 再调用 setLoginItemSettings(false) 删 StartupApproved
      const q2Order = [];
      let runExistedAtElectronDisable = null;
      let q2RejectDeleteRun = false;
      const q2App = {
        ...fakeApp,
        setLoginItemSettings(opts = {}) {
          if (!opts.openAtLogin) {
            q2Order.push('setLoginItemSettings(false)');
            runExistedAtElectronDisable = fakeApp.userRun.has(APP_ID);
          }
          return fakeApp.setLoginItemSettings(opts);
        }
      };
      const q2Ctrl = createAutoLaunchController({
        app: q2App,
        platform: 'win32',
        execPath: 'C:\\Suira\\Suira.exe',
        appRoot: ROOT,
        appId: APP_ID,
        readNamedEntry: (name) => fakeApp.readNamedEntry(name),
        deleteRunValue: (name) => {
          q2Order.push('deleteRunValue');
          if (q2RejectDeleteRun) return { ok: false, error: 'KEY_SET_VALUE denied' };
          const had = fakeApp.userRun.delete(name);
          return { ok: true, deleted: had };
        }
      });
      fakeApp.seedRawEntry(APP_ID, 'C:\\Suira\\Suira.exe', ['--background'], false);
      q2RejectDeleteRun = true;
      const q2Denied = q2Ctrl.apply({ enabled: false });
      q2RejectDeleteRun = false;
      assert.equal(q2Denied.ok, false);
      assert.equal(fakeApp.userApproved.get(APP_ID), false, 'Q2：删除 Run 失败时绝不能触碰或删除 StartupApproved 禁用态');
      assert.deepEqual(q2Order, ['deleteRunValue']);
      q2Order.length = 0;
      const q2Ok = q2Ctrl.apply({ enabled: false });
      assert.equal(q2Ok.ok, true);
      assert.deepEqual(q2Order, ['deleteRunValue', 'setLoginItemSettings(false)'], 'Q2：关闭必须先删 Run 再删 StartupApproved');
      assert.equal(runExistedAtElectronDisable, false, 'Q2：删除 StartupApproved 时 Run 必须已被移除，杜绝中间态可执行');

      // Q3：带 35 个参数的旧启动项在静默切换后崩溃，重启恢复必须无损写回全部 35 个参数
      const manyArgs = Array.from({ length: 35 }, (_, idx) => `arg-${idx + 1}`);
      await p4Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      fakeApp.seedRawEntry(APP_ID, 'C:\\Suira\\Suira.exe', manyArgs, null);
      const q3Store = new SuiraStore(storePath);
      const q3OrigSave = q3Store.save.bind(q3Store);
      let q3Saves = 0;
      let q3Crashed = false;
      q3Store.save = async () => {
        q3Saves += 1;
        if (q3Saves === 1) return q3OrigSave();
        q3Crashed = true;
        return new Promise(() => {});
      };
      const q3Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => q3Store,
        getPublicSettings: () => q3Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void q3Coord.update({ launchAtLoginSilent: false });
      for (let i = 0; i < 40 && !q3Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(q3Crashed, true);
      const q3Disk = new SuiraStore(storePath);
      assert.equal(q3Disk.getSettings().launchAtLoginTx?.prevSnap?.rawArgs?.length, 35, 'Q3：WAL 必须无损保存全部 35 个参数');
      const q3Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => q3Disk,
        getPublicSettings: () => q3Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const q3Rec = await q3Recover.sync();
      assert.equal(q3Rec.ok, true);
      assert.equal(q3Rec.recovered, true);
      assert.deepEqual(fakeApp.userRun.get(APP_ID)?.args, manyArgs, 'Q3：重启恢复必须完整还原全部 35 个参数，不得截断为 32 个');
      assert.equal(q3Disk.getSettings().launchAtLoginTx, null);

      // Q4：同时提交关闭自启 + 关闭静默，系统项删完后、最终落盘前崩溃 -> 前滚必须同时保留 launchAtLoginSilent: false
      await q3Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      fakeApp.seedRawEntry(APP_ID, 'C:\\Suira\\Suira.exe', ['--background'], null);
      const q4Store = new SuiraStore(storePath);
      const q4OrigSave = q4Store.save.bind(q4Store);
      let q4Saves = 0;
      let q4Crashed = false;
      q4Store.save = async () => {
        q4Saves += 1;
        if (q4Saves === 1) return q4OrigSave();
        q4Crashed = true;
        return new Promise(() => {});
      };
      const q4Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => q4Store,
        getPublicSettings: () => q4Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void q4Coord.update({ launchAtLogin: false, launchAtLoginSilent: false });
      for (let i = 0; i < 40 && !q4Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(q4Crashed, true);
      const q4Disk = new SuiraStore(storePath);
      const q4Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => ctrl,
        getStore: () => q4Disk,
        getPublicSettings: () => q4Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const q4Rec = await q4Recover.sync();
      assert.equal(q4Rec.ok, true);
      assert.equal(q4Rec.recovered, true);
      assert.equal(q4Disk.getSettings().launchAtLogin, false);
      assert.equal(q4Disk.getSettings().launchAtLoginSilent, false, 'Q4：关闭前滚必须保留同次提交的 launchAtLoginSilent: false');
      assert.equal(q4Disk.getSettings().launchAtLoginTx, null);

      // 场景 R：[Round 17 & Round 18 全部 P2 回归] 在 advapi32 API 层注入内存注册表替身，直接覆盖真实的
      // readWindowsLoginItem / deleteWindowsRunValue / restoreWindowsLoginItem 生产实现！
      const REG_RUN = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
      const REG_APP = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
      const makeFakeWinRegApi = () => {
        const keys = new Map([
          [REG_RUN.toLowerCase(), new Map()],
          [REG_APP.toLowerCase(), new Map()]
        ]);
        const handles = new Map();
        let nextHandle = 100;
        const opLog = [];
        const getKey = (subKey) => keys.get(String(subKey || '').toLowerCase()) || null;
        return {
          keys,
          opLog,
          seed(subKey, valueName, type, buffer) {
            const k = String(subKey).toLowerCase();
            if (!keys.has(k)) keys.set(k, new Map());
            keys.get(k).set(String(valueName), { type, buffer: Buffer.from(buffer) });
          },
          clear(subKey, valueName) {
            const m = getKey(subKey);
            if (m) m.delete(String(valueName));
          },
          getRaw(subKey, valueName) {
            const m = getKey(subKey);
            return m ? (m.get(String(valueName)) || null) : null;
          },
          open(_hKey, subKey, _opts, _sam, handleOut) {
            if (!getKey(subKey)) return 2; // ERROR_FILE_NOT_FOUND
            const h = ++nextHandle;
            handles.set(h, String(subKey));
            handleOut[0] = h;
            return 0;
          },
          create(_hKey, subKey, _res, _cls, _opts, _sam, _sec, handleOut) {
            const k = String(subKey).toLowerCase();
            if (!keys.has(k)) keys.set(k, new Map());
            const h = ++nextHandle;
            handles.set(h, String(subKey));
            handleOut[0] = h;
            return 0;
          },
          query(handle, valueName, _res, typeOut, dataBuf, sizeOut) {
            const subKey = handles.get(handle);
            const m = getKey(subKey);
            const entry = m ? m.get(String(valueName)) : null;
            if (!entry) return 2;
            typeOut[0] = entry.type;
            if (!dataBuf) {
              sizeOut[0] = entry.buffer.length;
              return 0;
            }
            entry.buffer.copy(dataBuf, 0, 0, Math.min(dataBuf.length, entry.buffer.length));
            sizeOut[0] = entry.buffer.length;
            return 0;
          },
          setVal(handle, valueName, _res, regType, dataPtr, cbData) {
            const subKey = handles.get(handle);
            const k = String(subKey).toLowerCase();
            const runExistedNow = Boolean(keys.get(REG_RUN.toLowerCase())?.has(String(valueName)));
            opLog.push({ op: 'setVal', subKey, valueName, regType, cbData, runExistedNow });
            const buf = (dataPtr && cbData > 0) ? Buffer.from(dataPtr.subarray(0, cbData)) : Buffer.alloc(0);
            keys.get(k).set(String(valueName), { type: regType, buffer: buf });
            return 0;
          },
          delVal(handle, valueName) {
            const subKey = handles.get(handle);
            const m = getKey(subKey);
            if (!m || !m.has(String(valueName))) return 2;
            opLog.push({ op: 'delVal', subKey, valueName });
            m.delete(String(valueName));
            return 0;
          },
          close(handle) {
            handles.delete(handle);
            return 0;
          }
        };
      };
      const fakeReg = makeFakeWinRegApi();
      // 模拟真实 Electron 45 / Chromium 拼接规则：不对空参数 "" 或仅含制表符 "a\tb" 补引号
      const chromiumBadJoin = (exePath, args = []) => {
        const parts = [`"${exePath}"`];
        for (const a of args) {
          const s = String(a);
          parts.push(s.includes(' ') ? `"${s}"` : s);
        }
        return parts.join(' ');
      };
      const rApp = {
        isPackaged: true,
        setLoginItemSettings(opts = {}) {
          const name = String(opts.name || APP_ID);
          if (opts.openAtLogin) {
            const cmd = chromiumBadJoin(String(opts.path || ''), Array.isArray(opts.args) ? opts.args : []);
            fakeReg.seed(REG_RUN, name, 1, Buffer.from(`${cmd}\0`, 'utf16le'));
            if (opts.enabled === false) {
              fakeReg.seed(REG_APP, name, 3, Buffer.from('030000000000000000000000', 'hex'));
            } else {
              fakeReg.clear(REG_APP, name);
            }
          } else {
            fakeReg.clear(REG_APP, name);
            fakeReg.clear(REG_RUN, name);
          }
        },
        getLoginItemSettings() {
          return { openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] };
        }
      };
      const rCtrl = createAutoLaunchController({
        app: rApp,
        platform: 'win32',
        execPath: 'C:\\Suira\\Suira.exe',
        appRoot: ROOT,
        appId: APP_ID,
        readNamedEntry: (name) => readWindowsLoginItem(name, fakeReg),
        writeRunValue: (name, cmd) => writeWindowsRunValue(name, cmd, fakeReg),
        deleteRunValue: (name) => deleteWindowsRunValue(name, fakeReg),
        restoreWinEntry: (name, snap, opts) => restoreWindowsLoginItem(name, snap, { ...opts, apiOverride: fakeReg })
      });

      // R1：真实 restoreWindowsLoginItem 在关闭已禁用项后 Phase 3 落盘失败时，必须先写 StartupApproved 再写 Run，且无损恢复原始字节
      await q4Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000000102030405060708', 'hex'));
      const r1Store = new SuiraStore(storePath);
      const r1OrigSave = r1Store.save.bind(r1Store);
      let r1Saves = 0;
      r1Store.save = async () => {
        r1Saves += 1;
        if (r1Saves === 2) throw new Error('ENOSPC R1 commit');
        return r1OrigSave();
      };
      const r1Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => r1Store,
        getPublicSettings: () => r1Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      fakeReg.opLog.length = 0;
      const r1Res = await r1Coord.update({ launchAtLogin: false });
      assert.equal(r1Res.ok, false);
      const r1Writes = fakeReg.opLog.filter((e) => e.op === 'setVal');
      assert.equal(r1Writes.length, 2, 'R1：真实 restoreWindowsLoginItem 应依次写回 StartupApproved 与 Run');
      assert.equal(r1Writes[0].subKey, REG_APP, 'R1：必须先写 StartupApproved');
      assert.equal(r1Writes[0].runExistedNow, false, 'R1：写 StartupApproved 时 Run 必须尚不存在，杜绝崩溃窗口可执行');
      assert.equal(r1Writes[1].subKey, REG_RUN, 'R1：随后再写回 Run');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID).buffer.toString('hex'), '030000000102030405060708');
      assert.equal(r1Store.getSettings().launchAtLoginTx, null);

      // R2：真实 restoreWindowsLoginItem 对含空参数 "" 与制表符 "a\tb" 的命令行无损恢复（不经 Chromium 重拼）
      const trickyCmd = '"C:\\Suira\\Suira.exe" "" "a\tb" tail';
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from(`${trickyCmd}\0`, 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await q4Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const r2Store = new SuiraStore(storePath);
      const r2OrigSave = r2Store.save.bind(r2Store);
      let r2Saves = 0;
      let r2Crashed = false;
      r2Store.save = async () => {
        r2Saves += 1;
        if (r2Saves === 1) return r2OrigSave();
        r2Crashed = true;
        return new Promise(() => {});
      };
      const r2Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => r2Store,
        getPublicSettings: () => r2Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void r2Coord.update({ launchAtLoginSilent: false });
      for (let i = 0; i < 40 && !r2Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(r2Crashed, true);
      const r2Disk = new SuiraStore(storePath);
      const r2Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => r2Disk,
        getPublicSettings: () => r2Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const r2Rec = await r2Recover.sync();
      assert.equal(r2Rec.ok, true);
      assert.equal(r2Rec.recovered, true);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID).buffer.toString('utf16le').replace(/\u0000+$/, ''), trickyCmd);
      assert.equal(r2Disk.getSettings().launchAtLoginTx, null, 'R2：无损恢复后 WAL 必须清零，不得拦截后续自启修改');
      assert.equal((await r2Recover.update({ launchAtLoginSilent: false })).ok, true);

      // R3：[Round 18 P2 #3] 真实 readWindowsLoginItem + restoreWindowsLoginItem 完整保留空 REG_SZ、零字节 REG_BINARY 与 REG_EXPAND_SZ(type=2)
      const rawCases = [
        { name: '空 REG_SZ (NUL)', runType: 1, runBuf: Buffer.from('\0', 'utf16le'), appType: 3, appBuf: Buffer.alloc(0) },
        { name: '零字节 REG_SZ + 零字节 REG_BINARY', runType: 1, runBuf: Buffer.alloc(0), appType: 3, appBuf: Buffer.alloc(0) },
        { name: 'REG_EXPAND_SZ', runType: 2, runBuf: Buffer.from('%LOCALAPPDATA%\\Suira\\Suira.exe --background\0', 'utf16le'), appType: 3, appBuf: Buffer.from('030000001122334455667788', 'hex') }
      ];
      for (const rc of rawCases) {
        fakeReg.seed(REG_RUN, APP_ID, rc.runType, rc.runBuf);
        fakeReg.seed(REG_APP, APP_ID, rc.appType, rc.appBuf);
        const snapBefore = rCtrl.snapshot({ silent: true });
        assert.equal(snapBefore.ok, true, rc.name);
        // 破坏原值
        fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Other.exe"\0', 'utf16le'));
        fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('020000000000000000000000', 'hex'));
        const restoredRaw = rCtrl.restore(snapBefore, true);
        assert.equal(restoredRaw.ok, true, `R3 恢复失败：${rc.name}`);
        const gotRun = fakeReg.getRaw(REG_RUN, APP_ID);
        const gotApp = fakeReg.getRaw(REG_APP, APP_ID);
        assert.equal(gotRun.type, rc.runType, `R3 必须保留 Run 原始注册表类型：${rc.name}`);
        assert.deepEqual(gotRun.buffer, rc.runBuf, `R3 必须按原始字节无损恢复 Run：${rc.name}`);
        assert.equal(gotApp.type, rc.appType, `R3 必须保留 StartupApproved 原始类型：${rc.name}`);
        assert.deepEqual(gotApp.buffer, rc.appBuf, `R3 必须按原始字节无损恢复 StartupApproved（含 0 字节）：${rc.name}`);
      }

      // R4：[Round 18 P2 #1] StartupApproved 原始字节被改写（同为禁用态但字节不同）时，sync() 必须识别差异并调用真实恢复器还原原始字节
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000000102030405060708', 'hex'));
      const r4Snap = rCtrl.snapshot({ silent: true });
      // 模拟崩溃前事务日志记录了原始字节，而当前注册表字节已被改写为另一组禁用字节
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000009999999999999999', 'hex'));
      await r2Disk.updateSettings({
        launchAtLogin: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          hasSilent: false,
          targetEnabled: false,
          targetSilent: true,
          prevSnap: r4Snap
        }
      });
      const r4Disk = new SuiraStore(storePath);
      const r4Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => r4Disk,
        getPublicSettings: () => r4Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const r4Rec = await r4Recover.sync();
      assert.equal(r4Rec.ok, true);
      assert.equal(r4Rec.recovered, true);
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID).buffer.toString('hex'), '030000000102030405060708', 'R4：必须检测到 approvedHex 差异并还原原始字节');
      assert.equal(r4Disk.getSettings().launchAtLoginTx, null);

      // R5：[Round 18 P2 #2] 原先只有孤立禁用 StartupApproved，启用写入 Run 后崩溃 -> 重启 sync() 必须调用真实恢复器删 Run 并完整还原原孤立禁用记录
      fakeReg.clear(REG_RUN, APP_ID);
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000aabbccddeeff0011', 'hex'));
      await r4Disk.updateSettings({ launchAtLogin: true, launchAtLoginTx: null });
      const r5Store = new SuiraStore(storePath);
      const r5OrigSave = r5Store.save.bind(r5Store);
      let r5Saves = 0;
      let r5Crashed = false;
      r5Store.save = async () => {
        r5Saves += 1;
        if (r5Saves === 1) return r5OrigSave();
        r5Crashed = true;
        return new Promise(() => {});
      };
      const r5Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => r5Store,
        getPublicSettings: () => r5Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void r5Coord.update({ launchAtLogin: true });
      for (let i = 0; i < 40 && !r5Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(r5Crashed, true);
      assert.ok(fakeReg.getRaw(REG_RUN, APP_ID), 'R5：崩溃前已写入 Run');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID), null, 'R5：崩溃前 Electron 已删原孤立禁用记录');
      const r5Disk = new SuiraStore(storePath);
      const r5Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => r5Disk,
        getPublicSettings: () => r5Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const r5Rec = await r5Recover.sync();
      assert.equal(r5Rec.ok, true);
      assert.equal(r5Rec.recovered, true);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID), null, 'R5：恢复必须删除未提交的 Run');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000aabbccddeeff0011', 'R5：必须完整恢复原有的孤立禁用 StartupApproved 记录');
      assert.equal(r5Disk.getSettings().launchAtLoginTx, null);

      // R6：[Round 19 P2 #1] Case 3 与 Case 4 写回 StartupApproved 暂时被拒绝时，必须保留 WAL，权限恢复后再次 sync() 还原原孤立禁用记录
      const origSetVal = fakeReg.setVal.bind(fakeReg);
      let denyApprovedWrite = false;
      fakeReg.setVal = (handle, valueName, res, regType, dataPtr, cbData) => {
        if (denyApprovedWrite && regType === 3) return 5; // ERROR_ACCESS_DENIED
        return origSetVal(handle, valueName, res, regType, dataPtr, cbData);
      };
      // Case 4：孤立禁用记录 -> 写 Run 后崩溃 -> 恢复时删了 Run 但写 StartupApproved 被拒绝 -> WAL 必须保留
      fakeReg.clear(REG_RUN, APP_ID);
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000123456789abcdef0', 'hex'));
      const r6Snap = rCtrl.snapshot({ silent: true });
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await r5Disk.updateSettings({
        launchAtLogin: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          hasSilent: false,
          targetEnabled: true,
          targetSilent: true,
          prevSnap: r6Snap
        }
      });
      denyApprovedWrite = true;
      const r6Case4Denied = await r5Recover.sync();
      assert.equal(r6Case4Denied.ok, false, 'R6 Case 4：写回 StartupApproved 被拒绝时必须失败');
      assert.ok(r5Disk.getSettings().launchAtLoginTx, 'R6 Case 4：恢复失败后绝不得清除 WAL');
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID), null, 'R6 Case 4：Run 已被先一步删除');
      // 此时已进入 Case 3（!Run && !Approved），再次在拒绝写入条件下 sync() 仍必须失败并保留 WAL
      const r6Case3Denied = await r5Recover.sync();
      assert.equal(r6Case3Denied.ok, false, 'R6 Case 3：写回孤立 StartupApproved 被拒绝时必须失败');
      assert.ok(r5Disk.getSettings().launchAtLoginTx, 'R6 Case 3：恢复失败后绝不得清除 WAL');
      // 权限恢复后再次 sync() -> 完整还原原孤立禁用字节并清除 WAL
      denyApprovedWrite = false;
      const r6Recovered = await r5Recover.sync();
      fakeReg.setVal = origSetVal;
      assert.equal(r6Recovered.ok, true);
      assert.equal(r6Recovered.recovered, true);
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000123456789abcdef0', 'R6：权限恢复后必须还原原始孤立禁用字节');
      assert.equal(r5Disk.getSettings().launchAtLoginTx, null);

      // R7：[Round 19 P2 #2 + Round 23 P2 #2/#4] 便携版迁移路径时启动 sync() 必须先持久化 WAL；写入后回读与回滚验证均失败 -> WAL 留存，权限恢复后下次 sync() 还原并完成迁移且完整保留原 StartupApproved 字节
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"D:\\OldPortable\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000deadbeef11223344', 'hex'));
      await r5Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const origQuery = fakeReg.query.bind(fakeReg);
      const r7OrigSetVal = fakeReg.setVal.bind(fakeReg);
      let r7FailReads = false;
      fakeReg.setVal = (handle, valueName, res, regType, dataPtr, cbData) => {
        const rc = r7OrigSetVal(handle, valueName, res, regType, dataPtr, cbData);
        // 首次写入 Run 后立即触发所有读取失败，模拟 apply 写完后回读与回滚验证均失败
        r7FailReads = true;
        return rc;
      };
      fakeReg.query = (handle, valueName, res, typeOut, dataBuf, sizeOut) => {
        if (r7FailReads) return 5;
        return origQuery(handle, valueName, res, typeOut, dataBuf, sizeOut);
      };
      const r7SyncFail = await r5Recover.sync();
      r7FailReads = false;
      fakeReg.query = origQuery;
      fakeReg.setVal = r7OrigSetVal;
      assert.equal(r7SyncFail.ok, false);
      const r7Disk = new SuiraStore(storePath);
      assert.ok(r7Disk.getSettings().launchAtLoginTx, 'R7：启动同步修改注册表失败且回滚验证失败时必须保留 WAL');
      const r7Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => r7Disk,
        getPublicSettings: () => r7Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const r7Rec = await r7Recover.sync();
      assert.equal(r7Rec.ok, true);
      assert.equal(rCtrl.snapshot({ silent: true }).rawPath, 'C:\\Suira\\Suira.exe', 'R7：恢复后单次 sync() 应直接完成新路径同步');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000deadbeef11223344', 'R7：权限恢复后必须完整保留原 StartupApproved 原始字节');
      assert.equal(r7Disk.getSettings().launchAtLoginTx, null);

      // R8：[Round 19 P2 #3] 两次 RegQueryValueExW 之间值从 12 字节缩成 0 字节 -> 必须返回 0 字节（approvedHex === ''），绝不能回退返回 12 个零字节
      let r8ProbeDone = false;
      const shrinkingReg = {
        open(_h, _s, _o, _sam, out) { out[0] = 1; return 0; },
        close() { return 0; },
        query(_h, _v, _r, typeOut, dataBuf, sizeOut) {
          typeOut[0] = 3; // REG_BINARY
          if (!dataBuf) {
            r8ProbeDone = true;
            sizeOut[0] = 12;
            return 0;
          }
          sizeOut[0] = 0; // 第二次查询时值已变为 0 字节
          return 0;
        }
      };
      const r8Read = readWindowsLoginItem(APP_ID, shrinkingReg);
      assert.equal(r8ProbeDone, true);
      assert.equal(r8Read.ok, true);
      assert.equal(r8Read.approvedExists, true);
      assert.equal(r8Read.approvedHex, '', 'R8：第二次查询返回 0 字节时绝不得回退成 12 个零字节');

      // 场景 S：[Round 20 3 项 P2 全覆盖]
      // S1：本地开启、系统 Run 缺失时启动 sync() 修复途中崩溃 -> 下次启动恢复清理未提交 Run，但必须保留 launchAtLogin: true（不得永久关闭）
      fakeReg.clear(REG_RUN, APP_ID);
      fakeReg.clear(REG_APP, APP_ID);
      await r7Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const s1Store = new SuiraStore(storePath);
      const s1OrigSave = s1Store.save.bind(s1Store);
      let s1Saves = 0;
      let s1Crashed = false;
      s1Store.save = async () => {
        s1Saves += 1;
        if (s1Saves === 1) return s1OrigSave();
        s1Crashed = true;
        return new Promise(() => {});
      };
      const s1Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s1Store,
        getPublicSettings: () => s1Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void s1Coord.sync();
      for (let i = 0; i < 40 && !s1Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(s1Crashed, true);
      assert.ok(fakeReg.getRaw(REG_RUN, APP_ID));
      const s1Disk = new SuiraStore(storePath);
      const s1Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s1Disk,
        getPublicSettings: () => ({
          ...s1Disk.getSettings(),
          autoLaunchStatus: rCtrl.status({ silent: s1Disk.getSettings().launchAtLoginSilent !== false })
        }),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const s1Rec = await s1Recover.sync();
      assert.equal(s1Rec.ok, true);
      assert.equal(s1Disk.getSettings().launchAtLogin, true, 'S1：启动修复中断恢复后必须保留原 launchAtLogin: true，不得永久关闭自启');
      assert.equal(s1Disk.getSettings().launchAtLoginTx, null);
      assert.ok(fakeReg.getRaw(REG_RUN, APP_ID), 'S1：单次启动 sync() 恢复后必须立即重建 Run 项，无需等到下一次重启');

      // S2a：启动 sync() 写 WAL 期间用户在任务管理器禁用了启动项 -> sync() 必须在写注册表前重检并保留该禁用态
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"D:\\OldPortable\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await s1Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const s2aStore = new SuiraStore(storePath);
      const s2aOrigSave = s2aStore.save.bind(s2aStore);
      let s2aSaves = 0;
      s2aStore.save = async () => {
        s2aSaves += 1;
        const r = await s2aOrigSave();
        if (s2aSaves === 1) {
          // 模拟写 WAL 期间用户在任务管理器中禁用随序
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('0300000077889900aabbccdd', 'hex'));
        }
        return r;
      };
      const s2aCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s2aStore,
        getPublicSettings: () => s2aStore.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const s2aRes = await s2aCoord.sync();
      assert.equal(s2aRes.ok, true);
      assert.equal(rCtrl.snapshot({ silent: true }).disabledBySystem, true, 'S2a：写 WAL 期间新增的任务管理器禁用态必须被保留，不得被覆盖');

      // S2b：静默开关 Phase 3 落盘期间用户在任务管理器禁用随序且落盘失败 -> 回滚必须恢复旧 Run 参数并保留新禁用记录
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await s2aStore.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const s2bStore = new SuiraStore(storePath);
      const s2bOrigSave = s2bStore.save.bind(s2bStore);
      let s2bSaves = 0;
      s2bStore.save = async () => {
        s2bSaves += 1;
        if (s2bSaves === 2) {
          // 模拟最终保存期间用户在任务管理器禁用随序，同时磁盘写入失败
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000cafebabe00112233', 'hex'));
          throw new Error('ENOSPC S2b');
        }
        return s2bOrigSave();
      };
      const s2bCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s2bStore,
        getPublicSettings: () => s2bStore.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const s2bRes = await s2bCoord.update({ launchAtLoginSilent: false });
      assert.equal(s2bRes.ok, false);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID)?.buffer.toString('utf16le').replace(/\u0000+$/, ''), '"C:\\Suira\\Suira.exe" --background');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000cafebabe00112233', 'S2b：静默回滚不得抹掉最终保存期间新增的任务管理器禁用记录');

      // S3：启动同步成功修复旧路径后必须广播 settings:changed，避免设置页长期显示旧路径警告
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"D:\\OldPortable\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await s1Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const s3Broadcasts = [];
      const s3Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s1Disk,
        getPublicSettings: () => ({
          ...s1Disk.getSettings(),
          autoLaunchStatus: rCtrl.status({ silent: s1Disk.getSettings().launchAtLoginSilent !== false })
        }),
        broadcast: (ch, payload) => s3Broadcasts.push({ ch, payload }),
        refreshTrayMenu: () => {}
      });
      const s3Res = await s3Coord.sync();
      assert.equal(s3Res.ok, true);
      assert.ok(
        s3Broadcasts.some((e) => e.ch === 'settings:changed' && e.payload.autoLaunchStatus.pathMismatch === false && e.payload.autoLaunchStatus.notice === ''),
        'S3：启动同步成功修复路径后必须广播 settings:changed 清除设置页旧路径警告'
      );

      // S4：[Round 21 P2 #1] 静默切换写入 Run 后、Phase 3 崩溃前用户在任务管理器禁用随序 -> 重启 sync() 崩溃恢复必须还原旧 Run 参数且保留新禁用记录
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await s1Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const s4Store = new SuiraStore(storePath);
      const s4OrigSave = s4Store.save.bind(s4Store);
      let s4Saves = 0;
      let s4Crashed = false;
      s4Store.save = async () => {
        s4Saves += 1;
        if (s4Saves === 1) return s4OrigSave();
        // Phase 2 已改写 Run 参数；此时用户在任务管理器禁用随序，随后进程在 Phase 3 保存前崩溃
        fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000feedface11223344', 'hex'));
        s4Crashed = true;
        return new Promise(() => {});
      };
      const s4Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s4Store,
        getPublicSettings: () => s4Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      void s4Coord.update({ launchAtLoginSilent: false });
      for (let i = 0; i < 40 && !s4Crashed; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(s4Crashed, true);
      const s4Disk = new SuiraStore(storePath);
      const s4Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s4Disk,
        getPublicSettings: () => s4Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const s4Rec = await s4Recover.sync();
      assert.equal(s4Rec.ok, true);
      assert.equal(s4Rec.recovered, true);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID)?.buffer.toString('utf16le').replace(/\u0000+$/, ''), '"C:\\Suira\\Suira.exe" --background', 'S4：崩溃恢复应还原旧 Run 参数');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000feedface11223344', 'S4：崩溃恢复绝不得撤销期间用户在任务管理器新增的禁用记录');
      assert.equal(s4Disk.getSettings().launchAtLoginTx, null);

      // S5：[Round 21 P2 #3] 旧路径启动项原为禁用态，启动 sync() 写 WAL 期间用户在任务管理器重新启用 -> sync() 更新路径后必须保持启用态，不得再次禁用
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"D:\\OldPortable\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000001111222233334444', 'hex'));
      await s4Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const s5Store = new SuiraStore(storePath);
      const s5OrigSave = s5Store.save.bind(s5Store);
      let s5Saves = 0;
      s5Store.save = async () => {
        s5Saves += 1;
        const r = await s5OrigSave();
        if (s5Saves === 1) {
          // 模拟写 WAL 期间用户在任务管理器重新启用随序（改为 0x02 启用或删除禁用项）
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('020000000000000000000000', 'hex'));
        }
        return r;
      };
      const s5Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => s5Store,
        getPublicSettings: () => s5Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const s5Res = await s5Coord.sync();
      assert.equal(s5Res.ok, true);
      assert.equal(rCtrl.snapshot({ silent: true }).rawPath, 'C:\\Suira\\Suira.exe', 'S5：路径应更新到新 exe');
      assert.equal(rCtrl.snapshot({ silent: true }).disabledBySystem, false, 'S5：写 WAL 期间用户刚做的重新启用绝不得被旧计划覆盖回禁用');

      // 场景 T：[Round 22 4 项 P2 全覆盖]
      // T1a：本地开启且 Run 缺失，WAL 落盘后、写 Run 前崩溃 -> 单次启动 sync() 清 WAL 后必须立即补建 Run
      fakeReg.clear(REG_RUN, APP_ID);
      fakeReg.clear(REG_APP, APP_ID);
      const t1aSnap = rCtrl.snapshot({ silent: true });
      await s5Store.updateSettings({
        launchAtLogin: true,
        launchAtLoginSilent: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          hasSilent: false,
          targetEnabled: true,
          targetSilent: true,
          prevSnap: t1aSnap
        }
      });
      const t1aDisk = new SuiraStore(storePath);
      const t1aCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => t1aDisk,
        getPublicSettings: () => t1aDisk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const t1aRes = await t1aCoord.sync();
      assert.equal(t1aRes.ok, true);
      assert.ok(fakeReg.getRaw(REG_RUN, APP_ID), 'T1a：WAL 落盘后写 Run 前崩溃，单次 sync() 必须立即重建 Run');
      assert.equal(t1aDisk.getSettings().launchAtLoginTx, null);

      // T1b：原先存在孤立启用(0x02)审批记录、Run 缺失，写 Run 后崩溃 -> 单次启动 sync() 必须最终建好 Run
      fakeReg.clear(REG_RUN, APP_ID);
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('020000000000000000000000', 'hex'));
      const t1bSnap = rCtrl.snapshot({ silent: true });
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await t1aDisk.updateSettings({
        launchAtLogin: true,
        launchAtLoginSilent: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          hasSilent: false,
          targetEnabled: true,
          targetSilent: true,
          prevSnap: t1bSnap
        }
      });
      const t1bDisk = new SuiraStore(storePath);
      const t1bCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => t1bDisk,
        getPublicSettings: () => t1bDisk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const t1bRes = await t1bCoord.sync();
      assert.equal(t1bRes.ok, true);
      assert.ok(fakeReg.getRaw(REG_RUN, APP_ID), 'T1b：原孤立启用审批项恢复后单次 sync() 必须立即补建 Run');
      assert.equal(t1bDisk.getSettings().launchAtLoginTx, null);

      // T2：启动同步补建 Run 后用户在任务管理器禁用随序并崩溃 -> 重启 sync() 必须保留该禁用记录，不得删掉后重建可运行项
      fakeReg.clear(REG_RUN, APP_ID);
      fakeReg.clear(REG_APP, APP_ID);
      const t2Snap = rCtrl.snapshot({ silent: true });
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000dead000122334455', 'hex'));
      await t1bDisk.updateSettings({
        launchAtLogin: true,
        launchAtLoginSilent: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          hasSilent: false,
          targetEnabled: true,
          targetSilent: true,
          prevSnap: t2Snap
        }
      });
      const t2Disk = new SuiraStore(storePath);
      const t2Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => t2Disk,
        getPublicSettings: () => t2Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const t2Res = await t2Coord.sync();
      assert.equal(t2Res.ok, true);
      assert.ok(fakeReg.getRaw(REG_RUN, APP_ID));
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000dead000122334455', 'T2：必须保留用户刚在任务管理器写入的禁用记录');
      assert.equal(t2Disk.getSettings().launchAtLoginTx, null);

      // T3：启动项原被禁用，静默切换写完 Run 后用户在任务管理器重新启用 -> 无论 Phase 3 落盘失败还是崩溃恢复，回滚旧 Run 参数后都不得重新禁用
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000001122334455667788', 'hex'));
      await t2Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const t3Store = new SuiraStore(storePath);
      const t3OrigSave = t3Store.save.bind(t3Store);
      let t3Saves = 0;
      t3Store.save = async () => {
        t3Saves += 1;
        if (t3Saves === 2) {
          // Phase 3 落盘期间用户在任务管理器重新启用随序，同时落盘失败
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('020000000000000000000000', 'hex'));
          throw new Error('ENOSPC T3');
        }
        return t3OrigSave();
      };
      const t3Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => t3Store,
        getPublicSettings: () => t3Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const t3FailRes = await t3Coord.update({ launchAtLoginSilent: false });
      assert.equal(t3FailRes.ok, false);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID)?.buffer.toString('utf16le').replace(/\u0000+$/, ''), '"C:\\Suira\\Suira.exe" --background');
      assert.equal(rCtrl.snapshot({ silent: true }).disabledBySystem, false, 'T3a：静默切换落盘失败回滚不得撤销期间用户的重新启用');

      // T3b：崩溃恢复路径
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000001122334455667788', 'hex'));
      const t3bSnap = rCtrl.snapshot({ silent: true });
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe"\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID); // 用户重新启用
      await t3Store.updateSettings({
        launchAtLogin: true,
        launchAtLoginSilent: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          hasSilent: true,
          targetEnabled: true,
          targetSilent: false,
          prevSnap: t3bSnap
        }
      });
      const t3bDisk = new SuiraStore(storePath);
      const t3bCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => t3bDisk,
        getPublicSettings: () => t3bDisk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const t3bRec = await t3bCoord.sync();
      assert.equal(t3bRec.ok, true);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID)?.buffer.toString('utf16le').replace(/\u0000+$/, ''), '"C:\\Suira\\Suira.exe" --background');
      assert.equal(rCtrl.snapshot({ silent: true }).disabledBySystem, false, 'T3b：崩溃恢复不得撤销期间用户的重新启用');

      // T4：首次 WAL 保存期间用户重新启用，第二次重写 WAL 期间用户再次禁用 -> apply(preserveDisabled:true) 同步读取最终禁用态，绝不得覆盖
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"D:\\OldPortable\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000001111111111111111', 'hex'));
      await t3bDisk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const t4Store = new SuiraStore(storePath);
      const t4OrigSave = t4Store.save.bind(t4Store);
      let t4Saves = 0;
      t4Store.save = async () => {
        t4Saves += 1;
        const r = await t4OrigSave();
        if (t4Saves === 1) {
          // 首次 WAL 保存后用户重新启用
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('020000000000000000000000', 'hex'));
        } else if (t4Saves === 2) {
          // 第二次重写 WAL 期间用户再次禁用！
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000009999999999999999', 'hex'));
        }
        return r;
      };
      const t4Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => t4Store,
        getPublicSettings: () => t4Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const t4Res = await t4Coord.sync();
      assert.equal(t4Res.ok, true);
      assert.equal(rCtrl.snapshot({ silent: true }).rawPath, 'C:\\Suira\\Suira.exe');
      assert.equal(rCtrl.snapshot({ silent: true }).disabledBySystem, true, 'T4：第二次写 WAL 期间用户再次禁用，apply 必须同步读到并保留禁用态');

      // 场景 U：[Round 23 4 项 P2 全覆盖]
      // U1（P2 #1）：启动同步补建 Run -> 用户在任务管理器禁用 -> 清 WAL 落盘失败，runOnly 回滚删掉 Run 后残留孤立禁用 StartupApproved 且 WAL 未清 -> 下次启动 sync() 必须保留孤立禁用记录，绝不得删掉后重建可运行 Run
      fakeReg.clear(REG_RUN, APP_ID);
      fakeReg.clear(REG_APP, APP_ID);
      await t4Store.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const u1Store = new SuiraStore(storePath);
      const u1OrigSave = u1Store.save.bind(u1Store);
      let u1Saves = 0;
      u1Store.save = async () => {
        u1Saves += 1;
        if (u1Saves === 1) return u1OrigSave(); // WAL 写入成功
        if (u1Saves === 2) {
          // Run 已写入，用户在任务管理器禁用，同时最终清 WAL 失败
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000baddcafe11223344', 'hex'));
          throw new Error('ENOSPC U1 clear WAL 1');
        }
        // 回滚成功后的二次清 WAL 也失败，导致 WAL 残留在磁盘
        throw new Error('ENOSPC U1 clear WAL 2');
      };
      const u1Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => u1Store,
        getPublicSettings: () => u1Store.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const u1Fail = await u1Coord.sync();
      assert.equal(u1Fail.ok, false);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID), null, 'U1：runOnly 回滚已删除未提交 Run');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000baddcafe11223344', 'U1：回滚后应留下孤立禁用 StartupApproved');
      const u1Disk = new SuiraStore(storePath);
      assert.ok(u1Disk.getSettings().launchAtLoginTx, 'U1：磁盘应残留未清除 WAL');
      const u1Recover = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => u1Disk,
        getPublicSettings: () => u1Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const u1Rec = await u1Recover.sync();
      assert.equal(u1Rec.ok, true);
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID), null, 'U1：重启恢复绝不得删除孤立禁用记录并重建可运行 Run');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000baddcafe11223344', 'U1：必须完整保留孤立禁用 StartupApproved');
      assert.equal(u1Disk.getSettings().launchAtLoginTx, null);

      // U2（P2 #2）：真实 writeWindowsRunValue 路径下，静默切换与启动路径同步绝不得对 StartupApproved 执行任何 setVal/delVal
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"D:\\OldPortable\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000001020304050607080', 'hex'));
      await u1Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      fakeReg.opLog.length = 0;
      const u2SyncRes = await u1Recover.sync();
      assert.equal(u2SyncRes.ok, true);
      assert.equal(
        fakeReg.opLog.filter((op) => op.subKey.toLowerCase() === REG_APP.toLowerCase()).length,
        0,
        'U2：启动路径同步使用原生 Run-only 写入时绝不得触碰 StartupApproved'
      );
      fakeReg.opLog.length = 0;
      const u2SilentRes = await u1Recover.update({ launchAtLoginSilent: false });
      assert.equal(u2SilentRes.ok, true);
      assert.equal(
        fakeReg.opLog.filter((op) => op.subKey.toLowerCase() === REG_APP.toLowerCase()).length,
        0,
        'U2：静默切换使用原生 Run-only 写入时绝不得触碰 StartupApproved'
      );
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '030000001020304050607080');

      // U3（P2 #3）：静默切换 Phase 3 落盘失败且注册表读取失败时：
      // U3a：具备原生 runOnly 时仅回滚 Run、绝不触碰并发新增的任务管理器禁用记录，且校验失败保留 WAL
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await u1Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const u3aStore = new SuiraStore(storePath);
      const u3aOrigSave = u3aStore.save.bind(u3aStore);
      const u3aOrigQuery = fakeReg.query.bind(fakeReg);
      let u3aSaves = 0;
      let u3aFailQuery = false;
      fakeReg.query = (h, v, r, t, d, s) => (u3aFailQuery ? 5 : u3aOrigQuery(h, v, r, t, d, s));
      u3aStore.save = async () => {
        u3aSaves += 1;
        if (u3aSaves === 2) {
          // 模拟 Phase 3 落盘期间用户在任务管理器禁用，同时注册表读权限受阻 + 磁盘落盘失败
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000aa11bb22cc33dd44', 'hex'));
          u3aFailQuery = true;
          throw new Error('ENOSPC U3a');
        }
        return u3aOrigSave();
      };
      const u3aCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => u3aStore,
        getPublicSettings: () => u3aStore.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      fakeReg.opLog.length = 0;
      const u3aRes = await u3aCoord.update({ launchAtLoginSilent: false });
      u3aFailQuery = false;
      fakeReg.query = u3aOrigQuery;
      assert.equal(u3aRes.ok, false);
      assert.equal(
        fakeReg.opLog.filter((op) => op.subKey.toLowerCase() === REG_APP.toLowerCase()).length,
        0,
        'U3a：读失败回滚 Run 时绝不得触碰 StartupApproved'
      );
      assert.equal(fakeReg.getRaw(REG_RUN, APP_ID)?.buffer.toString('utf16le').replace(/\u0000+$/, ''), '"C:\\Suira\\Suira.exe" --background');
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000aa11bb22cc33dd44', 'U3a：并发新增的任务管理器禁用记录必须完好无损');
      assert.ok(new SuiraStore(storePath).getSettings().launchAtLoginTx, 'U3a：读回校验失败时 WAL 必须保留在磁盘');

      // U3b：无原生 runOnly（仅 Electron 路径）在读失败时必须 fail-closed，绝不得用旧 prevSnap 覆盖未知 StartupApproved
      const u3bCtrl = createAutoLaunchController({
        app: rApp,
        platform: 'win32',
        execPath: 'C:\\Suira\\Suira.exe',
        appRoot: ROOT,
        appId: APP_ID,
        readNamedEntry: (name) => readWindowsLoginItem(name, fakeReg)
      });
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"C:\\Suira\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      await u1Disk.updateSettings({ launchAtLogin: true, launchAtLoginSilent: true, launchAtLoginTx: null });
      const u3bStore = new SuiraStore(storePath);
      const u3bOrigSave = u3bStore.save.bind(u3bStore);
      let u3bSaves = 0;
      let u3bFailQuery = false;
      fakeReg.query = (h, v, r, t, d, s) => (u3bFailQuery ? 5 : u3aOrigQuery(h, v, r, t, d, s));
      u3bStore.save = async () => {
        u3bSaves += 1;
        if (u3bSaves === 2) {
          fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000eeff001122334455', 'hex'));
          u3bFailQuery = true;
          throw new Error('ENOSPC U3b');
        }
        return u3bOrigSave();
      };
      const u3bCoord = createAutoLaunchCoordinator({
        getAutoLaunch: () => u3bCtrl,
        getStore: () => u3bStore,
        getPublicSettings: () => u3bStore.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const u3bRes = await u3bCoord.update({ launchAtLoginSilent: false });
      u3bFailQuery = false;
      fakeReg.query = u3aOrigQuery;
      assert.equal(u3bRes.ok, false);
      assert.equal(fakeReg.getRaw(REG_APP, APP_ID)?.buffer.toString('hex'), '03000000eeff001122334455', 'U3b：无原生 runOnly 且读失败时必须 fail-closed，绝不得用旧 prevSnap 抹掉禁用记录');
      assert.ok(new SuiraStore(storePath).getSettings().launchAtLoginTx, 'U3b：fail-closed 时必须保留 WAL');

      // U4（P2 #4）：便携版路径迁移 sync() 写完 WAL(isSync:true) 后、改写 Run 前崩溃（Case 1）-> 单次重启 sync() 必须清 WAL 并立即更新 Run 到新 exe 路径
      fakeReg.seed(REG_RUN, APP_ID, 1, Buffer.from('"D:\\OldPortable\\Suira.exe" --background\0', 'utf16le'));
      fakeReg.clear(REG_APP, APP_ID);
      const u4Snap = rCtrl.snapshot({ silent: true });
      await u1Disk.updateSettings({
        launchAtLogin: true,
        launchAtLoginSilent: true,
        launchAtLoginTx: {
          prevEnabled: true,
          prevSilent: true,
          hasSilent: false,
          isSync: true,
          targetEnabled: true,
          targetSilent: true,
          prevSnap: u4Snap
        }
      });
      const u4Disk = new SuiraStore(storePath);
      const u4Coord = createAutoLaunchCoordinator({
        getAutoLaunch: () => rCtrl,
        getStore: () => u4Disk,
        getPublicSettings: () => u4Disk.getSettings(),
        broadcast: () => {},
        refreshTrayMenu: () => {}
      });
      const u4Res = await u4Coord.sync();
      assert.equal(u4Res.ok, true);
      assert.equal(rCtrl.snapshot({ silent: true }).rawPath, 'C:\\Suira\\Suira.exe', 'U4：Case 1 清理中断的 sync WAL 后必须在同一次启动内立即完成新路径迁移');
      assert.equal(u4Disk.getSettings().launchAtLoginTx, null);

      {
        // 崩溃恢复只回滚 Run，保留原有孤立启用记录后来被任务管理器更新的字节。
        fakeReg.clear(REG_RUN, APP_ID);
        fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('020000000000000000000000', 'hex'));
        const crashStore = new SuiraStore(storePath);
        const saveBeforeCrash = crashStore.save.bind(crashStore);
        let crashSaves = 0;
        const atCommit = Promise.withResolvers();
        crashStore.save = () => {
          if (++crashSaves === 1) return saveBeforeCrash();
          atCommit.resolve();
          return new Promise(() => {});
        };
        const crashCoordinator = createAutoLaunchCoordinator({
          getAutoLaunch: () => rCtrl,
          getStore: () => crashStore
        });
        const interruptedSync = crashCoordinator.sync();
        await Promise.race([atCommit.promise, interruptedSync]);
        assert.equal(crashSaves, 2, '模拟在改写 Run 后进程退出');
        assert.ok(fakeReg.getRaw(REG_RUN, APP_ID));
        const liveApproved = Buffer.from('060000000000000000000000', 'hex');
        fakeReg.seed(REG_APP, APP_ID, 3, liveApproved);
        fakeReg.opLog.length = 0;
        const recoveryStore = new SuiraStore(storePath);
        const recoveryCoordinator = createAutoLaunchCoordinator({
          getAutoLaunch: () => rCtrl,
          getStore: () => recoveryStore
        });
        assert.equal((await recoveryCoordinator.sync()).ok, true);
        assert.deepEqual(fakeReg.getRaw(REG_APP, APP_ID).buffer, liveApproved);
        assert.ok(fakeReg.opLog.every((entry) => entry.subKey === REG_RUN));
        assert.equal(recoveryStore.getSettings().launchAtLoginTx, null);

        // 只改 Run 的事务，即使本地开关已开启，和显式请求开启也须能区分。
        const fullSnap = rCtrl.snapshot({ silent: true });
        fakeReg.seed(REG_APP, APP_ID, 3, Buffer.from('030000000000000000000000', 'hex'));
        const disabledSnap = rCtrl.snapshot({ silent: true });
        fakeReg.clear(REG_RUN, APP_ID);
        fakeReg.clear(REG_APP, APP_ID);
        const fullStore = new SuiraStore(storePath);
        await fullStore.updateSettings({
          launchAtLogin: true,
          launchAtLoginTx: {
            prevEnabled: true,
            prevSilent: true,
            targetEnabled: true,
            targetSilent: true,
            runOnly: false,
            prevSnap: disabledSnap
          }
        });
        const fullCoordinator = createAutoLaunchCoordinator({
          getAutoLaunch: () => rCtrl,
          getStore: () => fullStore
        });
        assert.equal((await fullCoordinator.sync()).ok, true);
        assert.equal(rCtrl.snapshot({ silent: true }).approvedHex, disabledSnap.approvedHex);
        assert.equal(rCtrl.snapshot({ silent: true }).runHex, fullSnap.runHex);
      }

      // Production Windows toggles use KEY_SET_VALUE and verify the actual named values.
      const nativeApp = {
        isPackaged: true,
        setLoginItemSettings() { assert.fail('toggle should use the native registry writer'); },
        getLoginItemSettings() { assert.fail('toggle should read the native registry'); }
      };
      const nativeReg = makeFakeWinRegApi();
      const nativeOpen = nativeReg.open;
      nativeReg.open = (key, subKey, opts, access, out) => {
        assert.ok(access === 1 || access === 2, 'open with only query or set access');
        return nativeOpen(key, subKey, opts, access, out);
      };
      const nativeController = (execPath) => createAutoLaunchController({
        app: nativeApp,
        platform: 'win32',
        execPath,
        readNamedEntry: name => readWindowsLoginItem(name, nativeReg),
        writeRunValue: (name, command) => writeWindowsRunValue(name, command, nativeReg),
        deleteRunValue: name => deleteWindowsRunValue(name, nativeReg),
        deleteStartupApproval: name => deleteWindowsStartupApproval(name, nativeReg),
        restoreWinEntry: (name, snap, opts) => restoreWindowsLoginItem(name, snap, { ...opts, apiOverride: nativeReg })
      });
      const native = nativeController('D:\\Portable with spaces\\随序.exe');
      nativeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000123456789abcdef0', 'hex'));
      assert.equal(native.apply({ enabled: true, preserveDisabled: true }).skipped, true);
      assert.equal(nativeReg.opLog.length, 0, 'Run-only writes must respect an orphaned disable at apply time');
      assert.equal(native.apply({ enabled: true }).ok, true);
      assert.equal(native.snapshot().rawPath, 'D:\\Portable with spaces\\随序.exe');
      assert.equal(native.snapshot().approvedExists, false);
      assert.deepEqual(nativeReg.opLog.map(entry => entry.subKey), [REG_RUN, REG_APP]);

      const longPath = nativeController(`D:\\${'a'.repeat(245)}\\Suira.exe`);
      nativeReg.opLog.length = 0;
      assert.match(longPath.apply({ enabled: true }).error, /路径太长/);
      assert.equal(nativeReg.opLog.length, 0);
      nativeReg.seed(REG_APP, APP_ID, 3, Buffer.from('03000000123456789abcdef0', 'hex'));
      assert.equal(native.apply({ enabled: false }).ok, true);
      assert.deepEqual(nativeReg.opLog.map(entry => entry.subKey), [REG_RUN, REG_APP]);

      const mixedStore = new SuiraStore(storePath);
      const mixedCoordinator = createAutoLaunchCoordinator({
        getAutoLaunch: () => native,
        getStore: () => mixedStore
      });
      const theme = mixedStore.getSettings().theme === 'dark' ? 'light' : 'dark';
      assert.equal((await mixedCoordinator.update({ launchAtLogin: true, theme })).ok, true);
      assert.equal(new SuiraStore(storePath).getSettings().theme, theme);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('5. [P2 回归] macOS requires-approval 开启/关闭/提示准确，且隐藏静默开关与拦截 second-instance --background', async () => {
    let macStatus = 'not-registered';
    let macRejectUnregister = false;
    let macWrites = 0;
    const macApp = {
      isPackaged: true,
      setLoginItemSettings(opts) {
        macWrites += 1;
        if (opts.openAtLogin) {
          macStatus = 'requires-approval';
        } else if (!macRejectUnregister) {
          macStatus = 'not-registered';
        }
      },
      getLoginItemSettings() {
        return { openAtLogin: macStatus === 'enabled', status: macStatus };
      }
    };
    const macCtrl = createAutoLaunchController({ app: macApp, platform: 'darwin', execPath: '/Applications/Suira.app' });
    assert.equal(macCtrl.supported, true);
    assert.equal(macCtrl.silentSupported, false);

    // 开启后处于 requires-approval（Electron 返回 openAtLogin: false）：应识别为已登记待批准，且提示指向 macOS 系统设置而非 Windows 任务管理器
    const onRes = macCtrl.apply({ enabled: true, silent: true });
    assert.equal(onRes.ok, true);
    assert.equal(onRes.requiresApproval, true);
    assert.match(onRes.notice, /系统设置/);
    assert.ok(!/任务管理器/.test(onRes.notice), 'macOS 提示不得提及 Windows 任务管理器');
    assert.equal(macCtrl.status().requiresApproval, true);
    assert.equal(macCtrl.status().enabled, true);

    const pending = {
      launchAtLogin: true,
      launchAtLoginTx: {
        prevEnabled: true, prevSilent: true, targetEnabled: false, targetSilent: true,
        prevSnap: macCtrl.snapshot()
      }
    };
    macStatus = 'enabled';
    const writesBeforeApproval = macWrites;
    const macCoordinator = createAutoLaunchCoordinator({
      getAutoLaunch: () => macCtrl,
      getStore: () => ({
        getSettings: () => pending,
        updateSettings: async patch => Object.assign(pending, patch)
      })
    });
    assert.equal((await macCoordinator.sync()).ok, true);
    assert.equal(pending.launchAtLoginTx, null);
    assert.equal(macWrites, writesBeforeApproval, '保留用户在系统设置中批准的登录项');
    assert.equal(macStatus, 'enabled');
    macStatus = 'requires-approval';

    // 注销失败仍停在 requires-approval 时，关闭必须报失败而不是误报成功
    macRejectUnregister = true;
    const failMacOff = macCtrl.apply({ enabled: false });
    assert.equal(failMacOff.ok, false);
    assert.match(failMacOff.error, /未能移除系统开机启动项/);
    macRejectUnregister = false;
    assert.equal(macCtrl.apply({ enabled: false }).ok, true);

    // second-instance --background 拦截与 UI 接线
    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
    const pkgSrc = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
    const secondInstance = mainSrc.match(/app\.on\('second-instance',[\s\S]*?\r?\n  \}\);/)?.[0];
    assert.match(
      secondInstance ?? '',
      /if \(getAutoLaunch\(\)\.shouldStartHidden\(args\)\) return;\s*(?:if \(IS_PREVIEW_MODE && args\.includes\('--panel'\)\) \{\s*void showQuickPanel\(\);\s*return;\s*\}\s*)?showMain\(\);/,
      '已有实例必须先拦截静默启动参数，再决定是否打开预览面板或主窗口'
    );
    assert.ok(mainSrc.includes('autoLaunchCoordinator.sync()'), '主进程启动同步必须走协调器并上报失败');
    assert.ok(mainSrc.includes('writeWindowsRunValue'), '主进程必须注入 Windows 仅写 Run 不碰 StartupApproved 的无竞态写入器');
    assert.ok(mainSrc.includes('deleteWindowsRunValue'), '主进程必须注入 Windows 先删 Run 再删 StartupApproved 的安全删除器');
    assert.ok(mainSrc.includes('restoreWindowsLoginItem'), '主进程必须注入 Windows 先写禁用记录再写原始命令行的无损恢复器');
    assert.ok(mainSrc.includes('Boolean(store.getSettings().launchAtLoginTx)'), '主进程启动时必须触发未完成 WAL 事务的崩溃恢复同步');
    assert.ok(appSrc.includes('silentRow.hidden = !silentSupported'));
    assert.ok(appSrc.includes('!enabled && hasOsEntry'), '本地开关关闭但系统仍有启动项时，设置页必须显示提示');
    assert.ok(appSrc.includes('先开启再关闭'), '本地关闭且系统残留启动项时提示必须准确引导先开启再关闭以移除');
    assert.ok(!appSrc.includes('launchAtLogin: !enabled'), '自启失败时不得用 !enabled 覆盖最新 state.settings');
    assert.ok(!appSrc.includes('launchAtLoginSilent: !silent'), '静默开关失败时不得用 !silent 覆盖最新 state.settings');
    assert.ok(pkgSrc.includes('node tests/test-auto-launch.js'), 'test:serial 清单必须包含 tests/test-auto-launch.js');
  });

  console.log(`\n共通过 ${passed} 项开机自启验证。`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
