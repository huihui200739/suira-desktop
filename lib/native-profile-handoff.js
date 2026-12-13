'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MARKER_NAME = '.suira-native-profile-handoff.json';
const ELECTRON_LOCK_NAME = 'lockfile';
const MARKER_VERSION = 1;
const LOCK_READY_TIMEOUT_MS = 15000;
const LOCK_RELEASE_TIMEOUT_MS = 2000;

function isAbsoluteProfilePath(value, platform = process.platform) {
  return typeof value === 'string' && (platform === 'win32' ? path.win32.isAbsolute(value) : path.isAbsolute(value));
}

function parseNativeStartArgs(args, { platform = process.platform } = {}) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new TypeError('Native startup arguments must be strings');
  }

  const migrationFlags = args.reduce((indexes, arg, index) => {
    if (arg === '--migrate-profile') indexes.push(index);
    return indexes;
  }, []);
  if (migrationFlags.length > 1) throw new Error('--migrate-profile may only be specified once');

  const allowEmptyFlags = args.filter(arg => arg === '--allow-empty-profile');
  if (allowEmptyFlags.length > 1) throw new Error('--allow-empty-profile may only be specified once');
  const allowEmptyProfile = args.includes('--allow-empty-profile');
  if (allowEmptyProfile && migrationFlags.length === 0) {
    throw new Error('--allow-empty-profile requires --migrate-profile');
  }
  if (migrationFlags.length === 0) {
    if (args.some(arg => ['--legacy-data-root', '--license-profile-dir', '--native-store-dir'].some(name =>
      arg === name || arg.startsWith(`${name}=`)))) {
      throw new Error('Profile layout switches require --migrate-profile');
    }
    return { profileDir: null, profileLayout: null, allowEmptyProfile: false,
      forwardedArgs: args.filter(arg => arg !== '--rebuild') };
  }

  const switches = {
    '--user-data-dir': 'electronUserDataDir',
    '--legacy-data-root': 'legacyDataRoot',
    '--license-profile-dir': 'licenseProfileDir',
    '--native-store-dir': 'nativeStoreDir'
  };
  const parsed = Object.fromEntries(Object.values(switches).map(name => [name, []]));
  const indexes = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const switchName = Object.keys(switches).find(name => arg === name || arg.startsWith(`${name}=`));
    if (!switchName) continue;
    let value;
    let consumed = 1;
    if (arg === switchName) {
      value = args[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${switchName} requires a profile path`);
      consumed = 2;
    } else {
      value = arg.slice(switchName.length + 1);
    }
    parsed[switches[switchName]].push(value);
    indexes.set(index, { switchName, consumed });
    if (consumed === 2) index += 1;
  }

  for (const [switchName, property] of Object.entries(switches)) {
    if (parsed[property].length !== 1 || !isAbsoluteProfilePath(parsed[property][0], platform)) {
      throw new Error(`--migrate-profile requires exactly one absolute ${switchName}`);
    }
  }

  const pathApi = platform === 'win32' ? path.win32 : path;
  const profileLayout = Object.fromEntries(Object.entries(switches).map(([switchName, property]) => [
    property, pathApi.resolve(parsed[property][0])
  ]));
  const profileDir = profileLayout.electronUserDataDir;
  const forwardedArgs = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--rebuild' || arg === '--migrate-profile' || arg === '--allow-empty-profile') continue;
    const parsedSwitch = indexes.get(index);
    if (parsedSwitch) {
      if (parsedSwitch.switchName === '--user-data-dir') forwardedArgs.push(`--user-data-dir=${profileDir}`);
      index += parsedSwitch.consumed - 1;
      continue;
    }
    forwardedArgs.push(arg);
  }

  if (forwardedArgs.includes('--check')) {
    throw new Error('--migrate-profile cannot be combined with --check');
  }
  return { profileDir, profileLayout, allowEmptyProfile, forwardedArgs };
}

async function resolveProfileDirectory(profileDir) {
  if (!isAbsoluteProfilePath(profileDir)) throw new Error('An absolute profile directory is required');
  const resolved = path.resolve(profileDir);
  const info = await fsp.lstat(resolved);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('The profile path must be an existing, real directory');
  }
  return await fsp.realpath(resolved);
}

function sameProfilePath(left, right) {
  const normalize = value => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase();
  return normalize(left) === normalize(right);
}

async function resolveAlignedProfile(profileDir, profileLayout) {
  const rootNames = ['electronUserDataDir', 'legacyDataRoot', 'licenseProfileDir', 'nativeStoreDir'];
  if (!profileLayout || rootNames.some(name => !isAbsoluteProfilePath(profileLayout[name]))) {
    throw new Error('Migration requires explicit absolute paths for all Electron and native profile roots');
  }

  const resolvedProfileDir = await resolveProfileDirectory(profileDir);
  const resolvedRoots = await Promise.all(rootNames.map(name => resolveProfileDirectory(profileLayout[name])));
  if (resolvedRoots.some(root => !sameProfilePath(root, resolvedProfileDir))) {
    throw new Error('Electron userData, legacy dataRoot, LicenseStore, and native SQLite paths must be the same directory');
  }
  return resolvedProfileDir;
}

async function readHandoffMarker(profileDir) {
  const markerPath = path.join(profileDir, MARKER_NAME);
  let info;
  try {
    info = await fsp.lstat(markerPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('The native profile handoff marker is not a regular file');

  let marker;
  try {
    marker = JSON.parse(await fsp.readFile(markerPath, 'utf8'));
  } catch (error) {
    throw new Error('The native profile handoff marker is unreadable', { cause: error });
  }
  if (marker.version !== MARKER_VERSION || !sameProfilePath(marker.profileDir, profileDir) ||
      !['pending', 'complete'].includes(marker.status)) {
    throw new Error('The native profile handoff marker is invalid or belongs to another profile');
  }
  return marker;
}

async function writeHandoffMarker(profileDir, marker) {
  const markerPath = path.join(profileDir, MARKER_NAME);
  const temporaryPath = `${markerPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const handle = await fsp.open(temporaryPath, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await fsp.rename(temporaryPath, markerPath);
  } catch (error) {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

// Match Electron's Windows profile lock sharing so an active instance and a handoff cannot overlap.
function powershellLockScript(profileDir) {
  const encodedPath = Buffer.from(profileDir, 'utf16le').toString('base64');
  return [
    "$ErrorActionPreference = 'Stop'",
    `$profilePath = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String('${encodedPath}'))`,
    "$lockPath = [System.IO.Path]::Combine($profilePath, 'lockfile')",
    '$stream = $null',
    'try {',
    '  $stream = [System.IO.FileStream]::new($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read, 1, [System.IO.FileOptions]::DeleteOnClose)',
    "  [Console]::Out.WriteLine('READY')",
    '  [Console]::Out.Flush()',
    '  while ($true) { $line = [Console]::In.ReadLine(); if ($null -eq $line -or $line -eq \'RELEASE\') { break } }',
    '} catch [System.IO.IOException] {',
    "  [Console]::Error.WriteLine('PROFILE_LOCKED')",
    '  exit 23',
    '} finally {',
    '  if ($null -ne $stream) { $stream.Dispose() }',
    '}'
  ].join('\n');
}

function acquireElectronProfileLock(profileDir, {
  spawnProcess = spawn,
  timeoutMs = LOCK_READY_TIMEOUT_MS,
  releaseTimeoutMs = LOCK_RELEASE_TIMEOUT_MS
} = {}) {
  const lockPath = path.join(profileDir, ELECTRON_LOCK_NAME);
  let existing;
  try {
    existing = fs.lstatSync(lockPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error('The Electron profile lock path is not a regular file');
  }

  const child = spawnProcess('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', powershellLockScript(profileDir)
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  return new Promise((resolve, reject) => {
    let settled = false;
    let ready = false;
    let releaseRequested = false;
    let exitInfo = null;
    let output = '';
    let errorOutput = '';
    let resolveExit;
    const exited = new Promise(resolveExited => { resolveExit = resolveExited; });
    let rejectLockLost;
    const lockLost = new Promise((_resolve, rejectLost) => { rejectLockLost = rejectLost; });
    lockLost.catch(() => {});
    const timeout = setTimeout(() => fail(new Error('Timed out while acquiring the Electron profile lock')), timeoutMs);

    const cleanup = () => clearTimeout(timeout);
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill();
      reject(error);
    };
    const assertHeld = () => {
      if (exitInfo) {
        throw new Error(`The Electron profile lock child exited during migration (exit ${exitInfo.code ?? exitInfo.signal})`);
      }
    };
    const release = async () => {
      if (exitInfo) {
        throw new Error(`The Electron profile lock child exited before release (exit ${exitInfo.code ?? exitInfo.signal})`);
      }
      releaseRequested = true;
      child.stdin.end('RELEASE\n');

      let timer;
      const releaseTimeout = new Promise((_, rejectTimeout) => {
        timer = setTimeout(() => rejectTimeout(new Error('Timed out while releasing the Electron profile lock')), releaseTimeoutMs);
      });
      try {
        const result = await Promise.race([exited, releaseTimeout]);
        if (result.code !== 0 || result.signal) {
          throw new Error(`Could not release the Electron profile lock (exit ${result.code ?? result.signal})`);
        }
      } catch (error) {
        if (error.message.includes('Timed out')) {
          child.kill();
          let killTimer;
          const killTimeout = new Promise((_, rejectTimeout) => {
            killTimer = setTimeout(() => rejectTimeout(new Error('The Electron profile lock child did not exit after termination')), releaseTimeoutMs);
          });
          try {
            await Promise.race([exited, killTimeout]);
          } catch (killError) {
            error.cause = killError;
          } finally {
            clearTimeout(killTimer);
          }
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    release.assertHeld = assertHeld;
    release.lost = lockLost;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (!ready && output.includes('READY')) {
        if (exitInfo) {
          fail(new Error(`The Electron profile lock child exited before its READY signal was received (exit ${exitInfo.code ?? exitInfo.signal})`));
          return;
        }
        ready = true;
        settled = true;
        cleanup();
        resolve(release);
      }
    });
    child.stderr.on('data', chunk => { errorOutput += chunk; });
    child.once('error', error => {
      const lockError = new Error(`Could not acquire the Electron profile lock: ${error.message}`, { cause: error });
      if (ready && !releaseRequested) rejectLockLost(lockError);
      fail(lockError);
    });
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      resolveExit(exitInfo);
      if (ready && !releaseRequested) {
        rejectLockLost(new Error(`The Electron profile lock child exited during migration (exit ${code ?? signal})`));
      }
      if (!ready && !settled) {
        const reason = errorOutput.includes('PROFILE_LOCKED')
          ? 'An Electron instance is using this profile. Close it before migration.'
          : `Could not acquire the Electron profile lock (exit ${code ?? signal})${errorOutput.trim() ? `: ${errorOutput.trim().slice(0, 300)}` : ''}`;
        fail(new Error(reason));
      }
    });
  });
}

async function handoffNativeProfile(profileDir, options = {}) {
  const resolvedProfileDir = await resolveAlignedProfile(profileDir, options.profileLayout);
  const acquireLock = options.acquireProfileLock || acquireElectronProfileLock;
  const releaseLock = await acquireLock(resolvedProfileDir, options.lockOptions);
  let operationError;
  let pendingMarker;
  let completeMarkerWritten = false;
  const restorePendingMarker = async () => {
    if (!completeMarkerWritten || !pendingMarker) return;
    await writeHandoffMarker(resolvedProfileDir, pendingMarker);
    completeMarkerWritten = false;
  };
  try {
    releaseLock.assertHeld?.();
    const existingMarker = await readHandoffMarker(resolvedProfileDir);
    const now = new Date().toISOString();
    const marker = existingMarker || {
      version: MARKER_VERSION,
      profileDir: resolvedProfileDir,
      status: 'pending',
      startedAt: now
    };
    pendingMarker = { ...marker, status: 'pending' };
    delete pendingMarker.migrationStatus;
    delete pendingMarker.completedAt;
    if (!existingMarker || existingMarker.status !== 'pending') {
      await writeHandoffMarker(resolvedProfileDir, pendingMarker);
    }

    const migrate = options.migrateElectronProfile || require('./native-store-migration').migrateElectronProfile;
    const controller = new AbortController();
    const migrationPromise = Promise.resolve().then(() => migrate(resolvedProfileDir, {
      ...options.migrationOptions,
      allowEmptyProfile: options.allowEmptyProfile === true,
      signal: controller.signal,
      assertLockHeld: () => releaseLock.assertHeld?.()
    }));
    migrationPromise.catch(() => {});
    let migration;
    if (releaseLock.lost) {
      const outcome = await Promise.race([
        migrationPromise.then(value => ({ value })),
        releaseLock.lost.then(error => ({ error }))
      ]);
      if (outcome.error) {
        controller.abort(outcome.error);
        await migrationPromise.catch(() => {});
        throw outcome.error;
      }
      migration = outcome.value;
    } else {
      migration = await migrationPromise;
    }
    releaseLock.assertHeld?.();
    if (!migration || !['migrated', 'already-migrated', 'recovered-native-key', 'legacy-missing'].includes(migration.status)) {
      throw new Error('Profile migration did not return a verified completion status');
    }
    if (migration.status === 'legacy-missing' && options.allowEmptyProfile !== true) {
      throw new Error('No legacy profile was found. Use --allow-empty-profile only to initialize an explicitly empty profile.');
    }
    const migrationStatus = migration.status === 'legacy-missing' ? 'empty-profile' : migration.status;
    const completed = {
      ...marker,
      status: 'complete',
      migrationStatus,
      completedAt: new Date().toISOString()
    };
    await writeHandoffMarker(resolvedProfileDir, completed);
    completeMarkerWritten = true;
    releaseLock.assertHeld?.();
    return { profileDir: resolvedProfileDir, markerPath: path.join(resolvedProfileDir, MARKER_NAME), migrationStatus };
  } catch (error) {
    operationError = error;
    try {
      await restorePendingMarker();
    } catch (pendingError) {
      error.pendingMarkerError = pendingError;
    }
    throw error;
  } finally {
    try {
      await releaseLock();
    } catch (releaseError) {
      if (operationError) {
        operationError.releaseError = releaseError;
      } else {
        try {
          await restorePendingMarker();
        } catch (pendingError) {
          releaseError.pendingMarkerError = pendingError;
        }
        throw releaseError;
      }
    }
  }
}

function assertLegacyProfileWritable(profileDir) {
  if (!isAbsoluteProfilePath(profileDir)) return;
  const markerPath = path.join(path.resolve(profileDir), MARKER_NAME);
  try {
    fs.lstatSync(markerPath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('This profile has been handed off to the native store. Start the native host to use it.');
}

function assertProfileDirectoriesAligned(profileDirs, expectedProfileDir) {
  if (!Array.isArray(profileDirs) || !isAbsoluteProfilePath(expectedProfileDir) ||
      profileDirs.some(profileDir => !isAbsoluteProfilePath(profileDir) || !sameProfilePath(profileDir, expectedProfileDir))) {
    throw new Error('Electron profile directories are not aligned with the active native profile');
  }
}

module.exports = {
  MARKER_NAME,
  acquireElectronProfileLock,
  assertLegacyProfileWritable,
  assertProfileDirectoriesAligned,
  handoffNativeProfile,
  isAbsoluteProfilePath,
  parseNativeStartArgs,
  readHandoffMarker,
  resolveProfileDirectory,
  resolveAlignedProfile
};
