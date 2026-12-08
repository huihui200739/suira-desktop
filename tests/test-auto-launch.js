'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { quoteWinArg, buildLoginItemPayload, createAutoLaunchController } = require('../lib/auto-launch');
const { SuiraStore } = require('../lib/store');

const ROOT = path.resolve(__dirname, '..');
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

function makeFakeElectronApp({ isPackaged = false, disabledBySystem = false, rejectWrite = false } = {}) {
  const entries = new Map();
  const keyOf = (opts = {}) => `${opts.path || ''}::${JSON.stringify(opts.args || [])}`;
  return {
    isPackaged,
    entries,
    setCalls: [],
    setLoginItemSettings(opts) {
      this.setCalls.push(opts);
      if (rejectWrite) return;
      const key = keyOf(opts);
      if (opts.openAtLogin) entries.set(key, true);
      else entries.delete(key);
    },
    getLoginItemSettings(opts) {
      if (opts) {
        const active = entries.has(keyOf(opts));
        return {
          openAtLogin: active,
          executableWillLaunchAtLogin: active ? !disabledBySystem : false,
          wasOpenedAtLogin: false,
          wasOpenedAsHidden: false
        };
      }
      const active = entries.size > 0;
      return {
        openAtLogin: active,
        executableWillLaunchAtLogin: active ? !disabledBySystem : false,
        wasOpenedAtLogin: false,
        wasOpenedAsHidden: false
      };
    }
  };
}

async function main() {
  console.log('\n== 开机自启（Auto-Launch）专项验证 ==');

  await test('1. Windows 参数安全引号转义与打包/开发模式启动载荷', () => {
    assert.equal(quoteWinArg('--background'), '--background');
    assert.equal(quoteWinArg('C:\\Users\\demo\\My App'), '"C:\\Users\\demo\\My App"');
    assert.equal(quoteWinArg('"C:\\Users\\demo\\My App"'), '"C:\\Users\\demo\\My App"');

    const devPayload = buildLoginItemPayload({
      platform: 'win32',
      isPackaged: false,
      execPath: 'C:\\suira-electron\\suira-dev.exe',
      appRoot: 'C:\\Users\\demo\\My App',
      enabled: true,
      silent: true
    });
    assert.deepEqual(devPayload, {
      openAtLogin: true,
      path: 'C:\\suira-electron\\suira-dev.exe',
      args: ['"C:\\Users\\demo\\My App"', '--background']
    });

    const prodSilent = buildLoginItemPayload({
      platform: 'win32',
      isPackaged: true,
      execPath: 'C:\\Program Files\\Suira\\Suira.exe',
      appRoot: 'C:\\ignored',
      enabled: true,
      silent: true
    });
    assert.deepEqual(prodSilent, {
      openAtLogin: true,
      path: 'C:\\Program Files\\Suira\\Suira.exe',
      args: ['--background']
    });

    const prodVisible = buildLoginItemPayload({
      platform: 'win32',
      isPackaged: true,
      execPath: 'C:\\Program Files\\Suira\\Suira.exe',
      enabled: true,
      silent: false
    });
    assert.deepEqual(prodVisible, {
      openAtLogin: true,
      path: 'C:\\Program Files\\Suira\\Suira.exe',
      args: []
    });

    const macPayload = buildLoginItemPayload({
      platform: 'darwin',
      isPackaged: true,
      execPath: '/Applications/Suira.app/Contents/MacOS/Suira',
      enabled: true,
      silent: true
    });
    assert.equal(macPayload.openAsHidden, true);
    assert.deepEqual(macPayload.args, ['--background']);
  });

  await test('2. 开启、切换静默参数与关闭能清理旧启动项不留重复键', () => {
    const fakeApp = makeFakeElectronApp({ isPackaged: true });
    const ctrl = createAutoLaunchController({
      app: fakeApp,
      platform: 'win32',
      execPath: 'C:\\Suira\\Suira.exe',
      appRoot: ROOT
    });
    assert.equal(ctrl.supported, true);

    const onRes = ctrl.apply({ enabled: true, silent: true });
    assert.equal(onRes.ok, true);
    assert.equal(onRes.enabled, true);
    assert.equal(fakeApp.entries.size, 1);
    assert.equal(ctrl.status({ silent: true }).enabled, true);

    // 切换为启动显示主窗口：旧的 --background 变体应先被清除，只剩 1 条有效注册项
    const visibleRes = ctrl.apply({ enabled: true, silent: false });
    assert.equal(visibleRes.ok, true);
    assert.equal(fakeApp.entries.size, 1);
    assert.equal(ctrl.status({ silent: false }).enabled, true);

    // 关闭自启：所有启动项均清除
    const offRes = ctrl.apply({ enabled: false, silent: false });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.enabled, false);
    assert.equal(fakeApp.entries.size, 0);
    assert.equal(ctrl.status({ silent: false }).enabled, false);
  });

  await test('3. 系统任务管理器禁用检测、sync 尊重禁用态及写入失败安全报错', () => {
    const disabledApp = makeFakeElectronApp({ isPackaged: true, disabledBySystem: true });
    const ctrl = createAutoLaunchController({
      app: disabledApp,
      platform: 'win32',
      execPath: 'C:\\Suira\\Suira.exe',
      appRoot: ROOT
    });
    const res = ctrl.apply({ enabled: true, silent: true });
    assert.equal(res.ok, true);
    assert.equal(res.disabledBySystem, true);
    const beforeSyncCalls = disabledApp.setCalls.length;
    const syncRes = ctrl.sync({ enabled: true, silent: true });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.disabledBySystem, true);
    assert.equal(disabledApp.setCalls.length, beforeSyncCalls, '任务管理器禁用时 sync 不得悄悄覆写');

    const rejectedApp = makeFakeElectronApp({ isPackaged: true, rejectWrite: true });
    const failCtrl = createAutoLaunchController({
      app: rejectedApp,
      platform: 'win32',
      execPath: 'C:\\Suira\\Suira.exe',
      appRoot: ROOT
    });
    const failRes = failCtrl.apply({ enabled: true, silent: true });
    assert.equal(failRes.ok, false);
    assert.match(failRes.error, /未能写入系统开机启动项/);

    const linuxCtrl = createAutoLaunchController({ app: disabledApp, platform: 'linux' });
    assert.equal(linuxCtrl.supported, false);
    assert.equal(linuxCtrl.apply({ enabled: true }).ok, false);
  });

  await test('4. Store 持久化 launchAtLogin / launchAtLoginSilent 并过滤非法类型', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-autolaunch-'));
    try {
      const storePath = path.join(tmp, 'store.json');
      const store = new SuiraStore(storePath);
      assert.equal(store.getSettings().launchAtLogin, false);
      assert.equal(store.getSettings().launchAtLoginSilent, true);

      await store.updateSettings({ launchAtLogin: true, launchAtLoginSilent: false });
      assert.equal(store.getSettings().launchAtLogin, true);
      assert.equal(store.getSettings().launchAtLoginSilent, false);

      // 非布尔值不得写入
      await store.updateSettings({ launchAtLogin: 'yes', launchAtLoginSilent: 0 });
      assert.equal(store.getSettings().launchAtLogin, true);
      assert.equal(store.getSettings().launchAtLoginSilent, false);

      // 重新加载验证落盘
      const reloaded = new SuiraStore(storePath);
      assert.equal(reloaded.getSettings().launchAtLogin, true);
      assert.equal(reloaded.getSettings().launchAtLoginSilent, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('5. 主进程、托盘菜单与设置页完整接线核对', () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
    assert.ok(mainSrc.includes("require('./lib/auto-launch')"));
    assert.ok(mainSrc.includes("label: '开机自动启动'"));
    assert.ok(mainSrc.includes('autoLaunch.openedHiddenAtLogin()'));
    assert.ok(htmlSrc.includes('id="setting-auto-launch"'));
    assert.ok(htmlSrc.includes('id="setting-auto-launch-silent"'));
    assert.ok(appSrc.includes('syncAutoLaunchUi'));
    assert.ok(appSrc.includes("launchAtLogin: enabled"));
    assert.ok(appSrc.includes("launchAtLoginSilent: silent"));
  });

  console.log(`\n共通过 ${passed} 项开机自启验证。`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
