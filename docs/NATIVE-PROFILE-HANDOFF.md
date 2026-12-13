# Native profile handoff

Profile migration requires an explicit existing directory for each Electron and native store root. All four paths must resolve to the same real directory before the launcher acquires the Electron lock:

```powershell
node tools/native-start.js --migrate-profile `
  --user-data-dir "D:\SuiraProfile" `
  --legacy-data-root "D:\SuiraProfile" `
  --license-profile-dir "D:\SuiraProfile" `
  --native-store-dir "D:\SuiraProfile"
```

`--user-data-dir` must be the actual Electron profile. `--legacy-data-root` must be the directory selected for `suira-data.json` and `suira-data.key`. `--license-profile-dir` must be the profile passed to Electron's LicenseStore. `--native-store-dir` must be the directory from which `suira-host` opens `suira.db`. A missing, non-absolute, or different path stops before lock acquisition or marker creation. Diagnostic flags alone never trigger migration.

An empty profile requires the additional explicit `--allow-empty-profile` flag. Without it, a missing legacy JSON/key pair leaves the marker pending and the native host does not start. The explicit empty-profile path records `empty-profile` after the migration check and allows the native host to initialize that profile.

Before migration, the launcher acquires the Windows Electron profile lock in the aligned directory and monitors its child process until migration finishes. If that child exits, the operation aborts and the pending marker stays in place. Lock release and forced termination both have finite timeouts. On successful legacy migration, the source JSON and key remain in place, while the native database and key are verified before the marker becomes complete.

Electron checks the configured `userData`, the selected legacy `dataRoot`, and the LicenseStore root before opening a writable LicenseStore. A separate LicenseStore profile is blocked. The current migration implementation cannot safely merge an independent license database into the native SQLite store, so the four-root alignment requirement intentionally prevents claiming that such credentials were migrated. A fallback `dataRoot` that differs from `userData` is also not supported by this handoff path until the profile layout is explicitly unified.

If migration fails, rerun the same explicit migration command after resolving the failure. The pending marker prevents the legacy writer from reopening that profile, and supported partial native migrations can be verified and resumed.
