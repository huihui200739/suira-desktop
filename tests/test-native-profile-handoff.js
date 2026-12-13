'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { KeyVault, decryptTask, encryptItem, encryptText } = require('../lib/crypto-store');
const { SuiraStore } = require('../lib/store');
const { main: runNativeStart } = require('../tools/native-start');
const {
  MARKER_NAME,
  acquireElectronProfileLock,
  assertLegacyProfileWritable,
  assertProfileDirectoriesAligned,
  handoffNativeProfile,
  parseNativeStartArgs,
  readHandoffMarker
} = require('../lib/native-profile-handoff');

const FIXTURE_KEY = crypto.randomBytes(32);
const WRAPPED_PREFIX = 'synthetic-key:';
const CODEC = {
  isReady: () => true,
  encode: item => encryptItem(FIXTURE_KEY, item),
  decode: item => require('../lib/crypto-store').decryptItem(FIXTURE_KEY, item),
  encodeTask: task => ({
    ...task,
    ...(task.title ? { title: encryptText(FIXTURE_KEY, task.title, `${task.id}:title`) } : {}),
    ...(task.snapshot ? { snapshot: encryptText(FIXTURE_KEY, JSON.stringify(task.snapshot), `${task.id}:snapshot`) } : {})
  }),
  decodeTask: task => decryptTask(FIXTURE_KEY, task)
};

function makeKeyVault() {
  return new KeyVault({
    protect: async key => Buffer.from(`${WRAPPED_PREFIX}${key.toString('base64')}`),
    unprotect: async wrapped => {
      const value = wrapped.toString('utf8');
      if (!value.startsWith(WRAPPED_PREFIX)) throw new Error('Synthetic key wrapper mismatch');
      return Buffer.from(value.slice(WRAPPED_PREFIX.length), 'base64');
    }
  });
}

async function makeTemporaryProfile(t) {
  const tempRoot = await fs.realpath(os.tmpdir());
  const profileDir = await fs.mkdtemp(path.join(tempRoot, 'suira-profile-handoff-'));
  assert.equal(path.dirname(profileDir), tempRoot);
  t.after(() => fs.rm(profileDir, { recursive: true, force: true, maxRetries: 3 }));
  return profileDir;
}

function alignedProfileLayout(profileDir, overrides = {}) {
  return {
    electronUserDataDir: profileDir,
    legacyDataRoot: profileDir,
    licenseProfileDir: profileDir,
    nativeStoreDir: profileDir,
    ...overrides
  };
}

function windowsMigrationArgs(profileDir = 'C:\\synthetic\\profile') {
  return [
    '--migrate-profile',
    `--user-data-dir=${profileDir}`,
    `--legacy-data-root=${profileDir}`,
    `--license-profile-dir=${profileDir}`,
    `--native-store-dir=${profileDir}`
  ];
}

async function writeSyntheticLegacyProfile(profileDir) {
  const vault = makeKeyVault();
  const wrappedKey = await vault.protect(FIXTURE_KEY);
  await fs.writeFile(path.join(profileDir, 'suira-data.key'), wrappedKey.toString('base64'));

  const legacyStore = new SuiraStore(path.join(profileDir, 'suira-data.json'), { codec: CODEC });
  legacyStore.addItem({
    id: 'synthetic-handoff-item',
    title: 'Synthetic fixture',
    text: 'Synthetic body used only by this test',
    meta: { note: 'Synthetic metadata' },
    source: { type: 'test', appName: 'synthetic fixture' }
  });
  const task = legacyStore.createTask('Synthetic task');
  legacyStore.updateTask(task.id, { snapshot: { capturedAt: 123, suspended: true, urls: ['https://example.org/synthetic'] } });
  const note = legacyStore.createNote({ id: 'synthetic-handoff-note', text: 'Synthetic note' });
  legacyStore.updateNoteText(note.id, 'Synthetic note body', 'Synthetic note title', '<p>Synthetic rich text</p>');
  await legacyStore.updateSettings({ encryptContent: true });
  await legacyStore.save();
  await legacyStore.dispose();
  return {
    jsonPath: path.join(profileDir, 'suira-data.json'),
    keyPath: path.join(profileDir, 'suira-data.key'),
    migrationOptions: { keyVaultFactory: makeKeyVault }
  };
}

test('diagnostic and unrelated arguments do not opt into profile migration', () => {
  const args = ['--diag', '--user-data-dir=C:\\synthetic\\profile', '--rebuild'];
  assert.deepEqual(parseNativeStartArgs(args, { platform: 'win32' }), {
    profileDir: null,
    profileLayout: null,
    allowEmptyProfile: false,
    forwardedArgs: ['--diag', '--user-data-dir=C:\\synthetic\\profile']
  });
  assert.deepEqual(parseNativeStartArgs(['--check'], { platform: 'win32' }), {
    profileDir: null,
    profileLayout: null,
    allowEmptyProfile: false,
    forwardedArgs: ['--check']
  });
});

test('explicit migration requires one absolute profile and forwards a normalized host option', () => {
  const profileDir = 'C:\\synthetic\\profile';
  assert.deepEqual(parseNativeStartArgs([
    '--diag', ...windowsMigrationArgs(profileDir), '--rebuild'
  ], { platform: 'win32' }), {
    profileDir,
    profileLayout: alignedProfileLayout(profileDir),
    allowEmptyProfile: false,
    forwardedArgs: ['--diag', '--user-data-dir=C:\\synthetic\\profile']
  });
  assert.throws(() => parseNativeStartArgs(['--migrate-profile'], { platform: 'win32' }), /exactly one/);
  assert.throws(() => parseNativeStartArgs([
    '--migrate-profile', '--user-data-dir=relative\\profile',
    '--legacy-data-root=C:\\synthetic\\profile', '--license-profile-dir=C:\\synthetic\\profile',
    '--native-store-dir=C:\\synthetic\\profile'
  ], { platform: 'win32' }), /absolute/);
  assert.throws(() => parseNativeStartArgs([
    '--migrate-profile', '--user-data-dir=C:\\synthetic\\one', '--user-data-dir=C:\\synthetic\\two',
    '--legacy-data-root=C:\\synthetic\\profile', '--license-profile-dir=C:\\synthetic\\profile',
    '--native-store-dir=C:\\synthetic\\profile'
  ], { platform: 'win32' }), /exactly one/);
  assert.throws(() => parseNativeStartArgs([
    ...windowsMigrationArgs(), '--check'
  ], { platform: 'win32' }), /cannot be combined/);
  const emptyProfileArgs = parseNativeStartArgs([...windowsMigrationArgs(), '--allow-empty-profile'], { platform: 'win32' });
  assert.equal(emptyProfileArgs.allowEmptyProfile, true);
  assert.equal(emptyProfileArgs.forwardedArgs.includes('--allow-empty-profile'), false);
  assert.throws(() => parseNativeStartArgs(['--allow-empty-profile'], { platform: 'win32' }), /requires --migrate-profile/);
});

test('native startup migrates only after explicit opt-in and launches only after handoff success', async () => {
  const calls = [];
  runNativeStart(['--diag', '--user-data-dir=C:\\synthetic\\profile'], {
    platform: 'win32',
    ensureNativeBinaries: options => calls.push(['ensure', options]),
    handoffNativeProfile: () => { calls.push(['handoff']); throw new Error('unexpected handoff'); },
    launchHost: (_executable, args) => calls.push(['launch', args])
  });
  assert.deepEqual(calls, [
    ['ensure', { buildIfMissing: true, force: false }],
    ['launch', ['--diag', '--user-data-dir=C:\\synthetic\\profile']]
  ]);

  const checkCalls = [];
  runNativeStart(['--check'], {
    platform: 'win32',
    ensureNativeBinaries: () => checkCalls.push('check-binaries'),
    handoffNativeProfile: () => checkCalls.push('unexpected-handoff'),
    launchHost: () => checkCalls.push('unexpected-launch'),
    log: () => {}
  });
  assert.deepEqual(checkCalls, ['check-binaries']);

  let completeHandoff;
  const orderedCalls = [];
  const startup = runNativeStart(windowsMigrationArgs(), {
    platform: 'win32',
    ensureNativeBinaries: () => orderedCalls.push('ensure'),
    handoffNativeProfile: (profileDir, options) => {
      orderedCalls.push(`handoff:${profileDir}`);
      assert.deepEqual(options.profileLayout, alignedProfileLayout(profileDir));
      assert.equal(options.allowEmptyProfile, false);
      return new Promise(resolve => { completeHandoff = resolve; });
    },
    launchHost: (_executable, args) => orderedCalls.push(`launch:${args.join('|')}`),
    log: () => {}
  });
  assert.deepEqual(orderedCalls, ['ensure', 'handoff:C:\\synthetic\\profile']);
  completeHandoff({ profileDir: 'C:\\synthetic\\profile', migrationStatus: 'migrated' });
  await startup;
  assert.deepEqual(orderedCalls, [
    'ensure',
    'handoff:C:\\synthetic\\profile',
    'launch:--user-data-dir=C:\\synthetic\\profile'
  ]);

  const failures = [];
  const launches = [];
  await runNativeStart(windowsMigrationArgs(), {
    platform: 'win32',
    ensureNativeBinaries: () => {},
    handoffNativeProfile: async () => { throw new Error('synthetic failure'); },
    launchHost: (...args) => launches.push(args),
    onError: error => failures.push(error.message)
  });
  assert.deepEqual(failures, ['synthetic failure']);
  assert.deepEqual(launches, []);
});

test('successful handoff migrates only the synthetic profile, keeps its legacy source, and blocks Electron writes', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const source = await writeSyntheticLegacyProfile(profileDir);
  const originalJson = await fs.readFile(source.jsonPath);
  const originalKey = await fs.readFile(source.keyPath);
  const releaseLock = async () => {};

  const result = await handoffNativeProfile(profileDir, {
    profileLayout: alignedProfileLayout(profileDir),
    acquireProfileLock: async () => releaseLock,
    migrationOptions: source.migrationOptions
  });

  assert.equal(result.migrationStatus, 'migrated');
  assert.equal(result.markerPath, path.join(profileDir, MARKER_NAME));
  assert.deepEqual(await fs.readFile(source.jsonPath), originalJson);
  assert.deepEqual(await fs.readFile(source.keyPath), originalKey);
  assert.ok((await fs.stat(path.join(profileDir, 'suira.db'))).isFile());
  assert.ok((await fs.stat(path.join(profileDir, 'suira-store.key'))).isFile());
  assert.equal((await readHandoffMarker(profileDir)).status, 'complete');
  assert.throws(() => assertLegacyProfileWritable(profileDir), /handed off/);

  const repeated = await handoffNativeProfile(profileDir, {
    profileLayout: alignedProfileLayout(profileDir),
    acquireProfileLock: async () => releaseLock,
    migrationOptions: source.migrationOptions
  });
  assert.equal(repeated.migrationStatus, 'already-migrated');
  assert.equal((await readHandoffMarker(profileDir)).status, 'complete');
});

test('failed migration leaves a retryable pending marker and never starts an old writer', async t => {
  const profileDir = await makeTemporaryProfile(t);
  let attempts = 0;
  const options = {
    profileLayout: alignedProfileLayout(profileDir),
    acquireProfileLock: async () => async () => {},
    migrateElectronProfile: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('Synthetic migration failure');
      return { status: 'migrated' };
    }
  };

  await assert.rejects(handoffNativeProfile(profileDir, options), /Synthetic migration failure/);
  assert.equal((await readHandoffMarker(profileDir)).status, 'pending');
  assert.throws(() => assertLegacyProfileWritable(profileDir), /handed off/);
  await handoffNativeProfile(profileDir, options);
  assert.equal((await readHandoffMarker(profileDir)).status, 'complete');
});

test('a partially published native migration retries under the pending handoff marker', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const source = await writeSyntheticLegacyProfile(profileDir);
  const originalJson = await fs.readFile(source.jsonPath);
  const originalKey = await fs.readFile(source.keyPath);
  const nativeKeyPath = path.join(profileDir, 'suira-store.key');
  const link = fs.link;
  fs.link = async (sourcePath, targetPath) => {
    if (targetPath === nativeKeyPath) throw new Error('Synthetic key publish failure');
    return link(sourcePath, targetPath);
  };
  try {
    await assert.rejects(handoffNativeProfile(profileDir, {
      profileLayout: alignedProfileLayout(profileDir),
      acquireProfileLock: async () => async () => {},
      migrationOptions: source.migrationOptions
    }), /Synthetic key publish failure/);
  } finally {
    fs.link = link;
  }

  assert.equal((await readHandoffMarker(profileDir)).status, 'pending');
  assert.ok((await fs.stat(path.join(profileDir, 'suira.db'))).isFile());
  await assert.rejects(fs.stat(nativeKeyPath), { code: 'ENOENT' });
  assert.throws(() => assertLegacyProfileWritable(profileDir), /handed off/);

  const result = await handoffNativeProfile(profileDir, {
    profileLayout: alignedProfileLayout(profileDir),
    acquireProfileLock: async () => async () => {},
    migrationOptions: source.migrationOptions
  });
  assert.equal(result.migrationStatus, 'recovered-native-key');
  assert.equal((await readHandoffMarker(profileDir)).status, 'complete');
  assert.deepEqual(await fs.readFile(source.jsonPath), originalJson);
  assert.deepEqual(await fs.readFile(source.keyPath), originalKey);
});

test('a live profile lock prevents a second migration attempt', { skip: process.platform !== 'win32' }, async t => {
  const profileDir = await makeTemporaryProfile(t);
  const release = await acquireElectronProfileLock(profileDir);
  let migrationInvoked = false;
  await assert.rejects(handoffNativeProfile(profileDir, {
    profileLayout: alignedProfileLayout(profileDir),
    migrateElectronProfile: async () => {
      migrationInvoked = true;
      return { status: 'migrated' };
    }
  }), /using this profile/);
  assert.equal(migrationInvoked, false);
  await assert.rejects(fs.stat(path.join(profileDir, MARKER_NAME)), { code: 'ENOENT' });
  await release();
  const retryRelease = await acquireElectronProfileLock(profileDir);
  await retryRelease();
});

test('profile roots must align before the lock or migration callback runs', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const otherProfileDir = await makeTemporaryProfile(t);
  let lockInvoked = false;
  let migrationInvoked = false;

  for (const rootName of ['electronUserDataDir', 'legacyDataRoot', 'licenseProfileDir', 'nativeStoreDir']) {
    await assert.rejects(handoffNativeProfile(profileDir, {
      profileLayout: alignedProfileLayout(profileDir, { [rootName]: otherProfileDir }),
      acquireProfileLock: async () => {
        lockInvoked = true;
        return async () => {};
      },
      migrateElectronProfile: async () => {
        migrationInvoked = true;
        return { status: 'migrated' };
      }
    }), /must be the same directory/);
  }

  assert.equal(lockInvoked, false);
  assert.equal(migrationInvoked, false);
  await assert.rejects(fs.stat(path.join(profileDir, MARKER_NAME)), { code: 'ENOENT' });
  assert.throws(() => assertProfileDirectoriesAligned([profileDir, otherProfileDir], profileDir), /not aligned/);
});

test('legacy-missing stays pending unless an explicit empty-profile migration is requested', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const baseOptions = {
    profileLayout: alignedProfileLayout(profileDir),
    acquireProfileLock: async () => async () => {},
    migrateElectronProfile: async () => ({ status: 'legacy-missing' })
  };

  await assert.rejects(handoffNativeProfile(profileDir, baseOptions), /No legacy profile was found/);
  assert.equal((await readHandoffMarker(profileDir)).status, 'pending');
  assert.throws(() => assertLegacyProfileWritable(profileDir), /handed off/);

  const result = await handoffNativeProfile(profileDir, { ...baseOptions, allowEmptyProfile: true });
  assert.equal(result.migrationStatus, 'empty-profile');
  assert.equal((await readHandoffMarker(profileDir)).status, 'complete');
});

function makeFakeLockChild({ releaseExit = null } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {
    if (releaseExit) child.emit('exit', releaseExit.code, releaseExit.signal);
    return true;
  };
  return child;
}

test('a READY lock child exit aborts migration and leaves the handoff pending', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const child = makeFakeLockChild();
  let migrationStarted;
  const migrationStartedPromise = new Promise(resolve => { migrationStarted = resolve; });
  const handoff = handoffNativeProfile(profileDir, {
    profileLayout: alignedProfileLayout(profileDir),
    lockOptions: { spawnProcess: () => child, timeoutMs: 500 },
    migrateElectronProfile: async (_directory, options) => {
      migrationStarted();
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    }
  });
  setImmediate(() => child.stdout.write('READY\n'));
  await migrationStartedPromise;
  child.emit('exit', 19, null);

  await assert.rejects(handoff, /lock child exited during migration/);
  assert.equal((await readHandoffMarker(profileDir)).status, 'pending');
});

test('native migration checks lock loss before publishing SQLite output', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const source = await writeSyntheticLegacyProfile(profileDir);
  const child = makeFakeLockChild();
  const baseVault = makeKeyVault();
  const handoff = handoffNativeProfile(profileDir, {
    profileLayout: alignedProfileLayout(profileDir),
    lockOptions: { spawnProcess: () => child, timeoutMs: 500 },
    migrationOptions: {
      keyVaultFactory: () => new KeyVault({
        protect: baseVault.protect,
        unprotect: async wrapped => {
          child.emit('exit', 19, null);
          return await baseVault.unprotect(wrapped);
        }
      })
    }
  });
  setImmediate(() => child.stdout.write('READY\n'));

  await assert.rejects(handoff, /lock child exited during migration/);
  assert.equal((await readHandoffMarker(profileDir)).status, 'pending');
  await assert.rejects(fs.stat(path.join(profileDir, 'suira.db')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(profileDir, 'suira-store.key')), { code: 'ENOENT' });
  assert.ok((await fs.stat(source.jsonPath)).isFile());
  assert.ok((await fs.stat(source.keyPath)).isFile());
});

test('lock release observes an exit that arrived before release was called', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const child = makeFakeLockChild();
  const releasePromise = acquireElectronProfileLock(profileDir, {
    spawnProcess: () => child,
    timeoutMs: 500,
    releaseTimeoutMs: 25
  });
  setImmediate(() => child.stdout.write('READY\n'));
  const release = await releasePromise;
  child.emit('exit', 7, null);

  const startedAt = Date.now();
  await assert.rejects(release(), /exited before release/);
  assert.ok(Date.now() - startedAt < 100);
});

test('a child exit queued before READY is not missed', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const child = makeFakeLockChild();
  const acquisition = acquireElectronProfileLock(profileDir, {
    spawnProcess: () => child,
    timeoutMs: 500
  });
  setImmediate(() => {
    child.emit('exit', 8, null);
    child.stdout.write('READY\n');
  });

  await assert.rejects(acquisition, /Could not acquire the Electron profile lock/);
});

test('lock release timeout terminates the child and returns within its bound', async t => {
  const profileDir = await makeTemporaryProfile(t);
  const child = makeFakeLockChild({ releaseExit: { code: null, signal: 'SIGTERM' } });
  const releasePromise = acquireElectronProfileLock(profileDir, {
    spawnProcess: () => child,
    timeoutMs: 500,
    releaseTimeoutMs: 20
  });
  setImmediate(() => child.stdout.write('READY\n'));
  const release = await releasePromise;

  const startedAt = Date.now();
  await assert.rejects(release(), /Timed out while releasing/);
  assert.ok(Date.now() - startedAt < 250);
});

