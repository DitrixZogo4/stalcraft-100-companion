# Stalcraft Companion — Windows Installer (D0b)

This document describes the D0b installer artifact, how it is built and
verified in CI, how updater signing works (and what is blocked), and how to
install/uninstall/update the product.

## Product layout

- **Installer artifact:** `StalcraftCompanion-setup.exe` (produced by Tauri 2
  NSIS from `Stalcraft Companion_<version>_x64-setup.exe`; LZMA; per-user
  `installMode: currentUser`; no admin rights required). Verified size on
  hosted CI: ~29.97 MiB (31,430,604 bytes for the 0.1.0 build in run
  `52596870824`) — target ≤60 MiB met.
- **Installed program:** `%LOCALAPPDATA%\Stalcraft Companion\`
  - `stalcraft-companion.exe` (Tauri shell; GUI + `--headless` automation),
  - `uninstall.exe`,
  - `resources\node\node.exe` — bundled official Node.js 26.15.0 win-x64,
  - `resources\sidecar\*.mjs` — staged production sidecar bundle (13 methods,
    no test code).
- **User data (kept across uninstall/reinstall/update):**
  `%LOCALAPPDATA%\StalcraftCompanion\` with `user.db`, `content/`, `media/`,
  `backups/`, `logs/app.log`, `logs/sidecar.log`.

## Bundled Node.js 26.15.0

`scripts/fetch-node.mjs` downloads
`https://nodejs.org/dist/v26.15.0/node-v26.15.0-win-x64.zip` and
`SHASUMS256.txt`, verifies the archive SHA-256 against the official checksum
and against the pinned value in `scripts/node-runtime.json`, extracts
`node.exe`, verifies `node.exe --version == v26.15.0` and records hashes:

| Item                            | Value                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| Version                         | 26.15.0 (win-x64)                                                                     |
| Archive size / SHA-256          | 41,178,511 bytes / `879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53` |
| `node.exe` size / SHA-256       | 99,943,752 bytes / `0f5adbd4ce3862a1e2105a32f0eeef8343ce57292547ca2e41b2f82ffb86dc73` |
| Official `SHASUMS256.txt` match | verified by script & CI step 1                                                        |

Production launch uses only the bundled absolute path
`<resource_dir>\resources\node\node.exe` with `PATH=""` and `NODE_OPTIONS`
removed; there is no system Node lookup and no `D0A_NODE_BIN` override in
production (`SidecarManager::production`). System Node is used on CI only for
build tooling and sidecar tests.

## WebView2

`bundle.windows.webviewInstallMode` is
`{ "type": "embedBootstrapper", "silent": true }`: the installer embeds the
small WebView2 bootstrapper (~1.8 MiB) and downloads/installs the Evergreen
runtime only when it is missing. If the runtime is already present (hosted CI
runner has WebView2 158.x), installation does not need the bootstrapper.
Offline WebView2 (`offlineInstaller`) would add ~127 MiB and exceed the 60 MiB
target; the **absence path was not exercised on a machine without WebView2**
(NOT VERIFIED). The GUI launch smoke (`stalcraft-companion.exe` normal start)
is recorded on hosted `windows-latest`.

## Building the installer

```powershell
cd experiments/d0-desktop-poc
pnpm install --frozen-lockfile
node scripts/fetch-node.mjs          # downloads + verifies Node 26.15.0 → src-tauri/resources/node/node.exe
node scripts/stage-sidecar.mjs       # copies production allowlist → src-tauri/resources/sidecar
node scripts/check-prod-bundle.mjs   # fails on test.* methods/files/symbols in the staged bundle
pnpm exec tauri signer generate -w $env:RUNNER_TEMP\d0b-test-signing\test.key --ci   # test key only
$env:TAURI_SIGNING_PRIVATE_KEY = "$env:RUNNER_TEMP\d0b-test-signing\test.key"
# config override for the matching public key (test builds only):
# { "plugins": { "updater": { "pubkey": "<test.key.pub>", "dangerousInsecureTransportProtocol": true } } }
pnpm tauri build --config <override.json>          # full NSIS installer + updater .sig (bundle.active=true)
node scripts/collect-bundle.mjs --version 0.1.0 --out-dir artifacts/installer-0.1.0
```

`tauri.conf.json` has `bundle.active=true`, `targets=["nsis"]`,
`createUpdaterArtifacts=true`, resources `resources/node` +
`resources/sidecar`, `app.windows=[]` (the main window is created at runtime
by `src-tauri/src/lib.rs`; headless mode never creates a window).

For the N+1 update build CI runs `node scripts/set-version.mjs 0.2.0` (updates
`package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`) and builds
again with the same test key.

## Updater signing and manifest

- `tauri-plugin-updater` is registered in `lib.rs`; `tauri.conf.json` contains
  `plugins.updater.pubkey`, an HTTPS GitHub Releases `latest.json` endpoint and
  `windows.installMode="quiet"`.
- The committed `pubkey` is a real minisign public key, but its private key is
  **not present in the repository or CI**. **Production signing is therefore
  BLOCKED / NOT VERIFIED.** No production update has been signed.
- CI generates an **ephemeral test signing key** per run
  (`tauri signer generate --ci`), overrides `plugins.updater.pubkey` via
  `tauri build --config`, signs N and N+1 with it, and serves a local HTTP
  update manifest to verify N→N+1 (with
  `dangerousInsecureTransportProtocol=true` only in that test config). This is
  test signing, not production signing.
- To enable real releases: generate a production keypair offline, store the
  private key and password in GitHub Secrets (`TAURI_SIGNING_PRIVATE_KEY`,
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`), put only the public key into
  `tauri.conf.json` `plugins.updater.pubkey`, publish the NSIS setup.exe,
  its `.sig` and `latest.json` (format below) as GitHub Release assets, and
  configure Authenticode signing separately (`signCommand`).

`latest.json` static manifest format:

```json
{
  "version": "0.2.0",
  "notes": "release notes",
  "pub_date": "2026-12-29T00:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<contents of StalcraftCompanion-setup.exe.sig>",
      "url": "https://github.com/DitrixZogo4/stalcraft-100-companion/releases/download/v0.2.0/StalcraftCompanion-setup.exe"
    }
  }
}
```

Updater behaviour (`StalcraftCompanion.exe --headless update <manifest-url>`):

1. `check()`: only versions **strictly greater** than the current app version
   are offered; lower/equal versions return
   `{ok:true, updated:false, reason:"no_update_or_downgrade_rejected"}`.
2. For an offered update: `backups.create {kind:"pre-update"}` through the
   running sidecar, then a fail-closed sidecar shutdown before the installer is
   launched. The updater requires `manager.shutdown_confirmed()==true` and the
   complete mandatory `shutdown_complete` schema: exact `true` for `ok`,
   `dbClosed`, `checkpointed`, `drained`, `actorOk`; mandatory booleans
   `rollbackAttempted`, `rollbackSucceeded`, `rolledBack` which must all be
   `false` or all `true`; mandatory `closeError`, `rollbackError`,
   `checkpointError` present and `null`; mandatory strictly empty `errors`
   array; mandatory `checkpoint` object with `busy == 0` and
   `checkpointed == log` (unsigned integers). Missing, wrong-type, contradictory
   or error-carrying ACKs are rejected. Only a fully valid ACK prints
   `{ok:true, updated:true, stage:"installing", preUpdateBackup,
sidecarShutdown}` and calls `download_and_install`. Any other ACK (or
   missing/unsuccessful shutdown) returns `PRE_UPDATE_SHUTDOWN_FAILED` without
   calling `download_and_install`, launching NSIS, or changing the installed
   version; the database and pre-update backup remain intact. The Rust suite
   exercises 48 invalid ACK cases plus no-ACK through this real control path,
   all with zero install-closure calls.
3. Signature verification uses the compiled public key; a tampered signature
   returns `UPDATE_INSTALL_FAILED` (`The signature verification failed`) and
   leaves N installed with data intact (CI also creates a post-rejection
   manual backup with `integrity:"ok"` to confirm the DB is still readable).
4. On Windows the plugin runs the NSIS installer and exits the process;
   `restart_after_install(false)` is used so CI can verify the new version
   explicitly (`--headless rpc health` → `appVersion: 0.2.0`).

## Install / uninstall / reinstall behaviour

- Silent install: `StalcraftCompanion-setup.exe /S` (per-user NSIS). Install
  dir `%LOCALAPPDATA%\Stalcraft Companion\`; no elevation required.
- Uninstall: `%LOCALAPPDATA%\Stalcraft Companion\uninstall.exe /S` removes
  program files/resources; `%LOCALAPPDATA%\StalcraftCompanion\` (user.db,
  content, media, backups, logs) is preserved.
- Reinstall after uninstall uses the existing database (verified: guide
  persisted, `appVersion` correct).
- Launch check on CI uses a **clean PATH** (`C:\Windows\System32;C:\Windows`)
  and confirms the sidecar `execPath` is the installed
  `resources\node\node.exe` (v26.15.0).

## CI (`d0b-windows-installer.yml`)

Triggers: push to `spike/d0b-windows-installer`, PR to
`spike/d0a-tauri-sidecar-sqlite`, `workflow_dispatch`; `permissions:
contents: read`. One `windows-latest` job performs the 17 check groups:

1. Node version/SHA-256 verification (official SHASUMS + pinned file);
2. sidecar tests (65, including fail-closed shutdown + DB actor fault tests);
3. IPC/shutdown regression tests (inside sidecar + Rust tests);
4. frontend typecheck/build (`tsc --noEmit && vite build`);
5. Rust tests (`cargo test --locked`, 13 tests, including 48 invalid strict-schema ACK cases, real production-bundle schema check and updater control-path fail-closed cases);
6. NSIS build (`pnpm tauri build`, real bundle, setup.exe + updater `.sig`);
7. setup.exe presence/collection (`scripts/collect-bundle.mjs`);
8. bundled Node presence inside installed layout + installed sidecar guard;
9. absence of test-only RPCs (staged guard + installed bundle scan);
10. installation (`/S`);
11. clean-PATH launch with bundled Node (`--headless rpc health`);
12. test guide creation (Cyrillic guide, publish, list);
13. restart and data persistence;
14. backup/restore + manual export + verifyLatest + restore via staging;
15. updater N→N+1 (tampered signature rejected with DB backup/integrity
    check, complete fail-closed shutdown ack required before install, update
    applied, data/backups preserved, downgrade rejected);
16. performance (cold start ×30, restart probe ×5, load 100/500/32,
    heartbeat during backup/export/verify/restore);
17. checksums/sizes/versions summary and artifact upload
    (`d0b-windows-artifacts`: setup.exe N + N+1, logs, reports, performance
    CSV/JSON, SHA256SUMS, versions).

**Hosted runner caveat:** `windows-latest` (Windows Server 2025 image with
preinstalled tooling) is not a clean Windows 11 VM; clean-VM verification is
**NOT VERIFIED**.
