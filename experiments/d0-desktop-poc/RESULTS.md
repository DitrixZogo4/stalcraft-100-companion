# D0b — Results (Windows installer, bundled Node, backups, updater, performance)

Branch: `spike/d0b-windows-installer` (Draft PR #52 → base
`spike/d0a-tauri-sidecar-sqlite`, **not `main`**).
Starting SHA of this follow-up: `18fe8a68458e65232516becba36e5cbe16957fdb`
(parent `1e45091d07452b5130a7f528d35837f3c5efb6c0`).
Verified code commit carrying the D0b implementation:
`f5466c406d4bc4f5d4c485bbda1b90006c1dbd54`.

All numbers below come from the D0b workflow run on that exact commit
(`52596870824`) and its artifact; nothing is carried over from D0a CI runs.
The final docs commit on this branch changes only `README.md`, `INSTALLER.md`
and this `RESULTS.md`, and is re-verified by the same workflow on the final
HEAD (run IDs are in the PR checks and final report).

## Environment (hosted CI runner — NOT a clean Windows 11 VM)

| Item                     | Value                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runner                   | GitHub-hosted `windows-latest`, image `win25-vs2026 20261213.340.1` (Windows Server 2025 Datacenter, NT 10.0.26100)                                                                        |
| CPU / RAM                | 4 vCPU (AMD EPYC 9V45 96-Core host), 16,379 MiB                                                                                                                                            |
| CI tooling Node / pnpm   | v26.15.0 / 12.29.0                                                                                                                                                                         |
| Rust                     | rustc 1.101.0 (4fe83d837 2026-12-22), cargo 1.101.0 (6b5fa4792 2026-12-16), stable MSVC                                                                                                    |
| WebView2 runtime present | 158.0.4370.61 (hosted runner has WebView2; absence path NOT VERIFIED)                                                                                                                      |
| Bundled Node.js runtime  | official Node 26.15.0 win-x64 (`node-v26.15.0-win-x64.zip`, 41,178,511 bytes, SHA-256 `879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53`, official `SHASUMS256.txt` match) |
| Bundled `node.exe`       | 99,943,752 bytes, SHA-256 `0f5adbd4ce3862a1e2105a32f0eeef8343ce57292547ca2e41b2f82ffb86dc73`, `--version` = `v26.15.0`                                                                     |

## CI run (D0b workflow, push event)

- Workflow: `.github/workflows/d0b-windows-installer.yml` (`D0b Windows Installer`).
- **Run #6 — ID `52596870824`**, head `f5466c406d4bc4f5d4c485bbda1b90006c1dbd54`,
  event `push` — **completed / success**.
- Job `windows-installer`: **26/26 steps success**.
- Artifact **`d0b-windows-artifacts`** — ID **`18176539684`**,
  **94,299,864 bytes**, not expired; contains `StalcraftCompanion-setup.exe`
  (N=0.1.0), `installer-0.2.0/StalcraftCompanion-setup.exe` (N+1, test-signed),
  logs, reports, performance CSV/JSON, `SHA256SUMS.txt`, versions/trees.

### Installers produced and verified

| Artifact                                                   | Bytes      | MiB   | SHA-256                                                            | Updater signature                |
| ---------------------------------------------------------- | ---------- | ----- | ------------------------------------------------------------------ | -------------------------------- |
| `StalcraftCompanion-setup.exe` (N=0.1.0)                   | 31,430,604 | 29.97 | `a1ea259a8b4deeefa06df118550a1f832480a6ad3d3e8c2ebd5ae6e1bcf2d44e` | `.sig` present (452 B, test key) |
| `installer-0.2.0/StalcraftCompanion-setup.exe` (N+1=0.2.0) | 31,433,912 | 29.98 | `b532877873ebcb16f2d838c04e4ca3baa9642d4357a06de8fc84926ef37da6ea` | `.sig` present (452 B, test key) |

- Target ≤60 MiB met (~30 MiB). Real NSIS bundle (`bundle.active=true`,
  `installMode=currentUser`, LZMA, WebView2 `embedBootstrapper`), built by
  `pnpm tauri build` (not `--no-bundle`).
- N+1 build used the same pipeline with an **ephemeral CI test signing key**
  (no production private key exists in repo/CI).

### Installer / clean-PATH / persistence / backup-restore E2E (`installer-test-report.json`: ok=true, 11/11 steps)

| Check                                                                                               | Result                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Silent install `/S` (NSIS currentUser)                                                              | PASS — installed to `C:\Users\runneradmin\AppData\Local\Stalcraft Companion\stalcraft-companion.exe`                                                                                                                                                                                                                                           |
| Installed layout                                                                                    | PASS — `resources/node/node.exe` (v26.15.0, SHA-256 matches pinned), 13 staged sidecar `.mjs` files, no test files; resource tree `resources/node/node.exe` + `resources/sidecar/*.mjs`                                                                                                                                                        |
| WebView2 runtime presence (informational)                                                           | runner has WebView2 158.0.4370.61; installer embeds bootstrapper; absence path NOT VERIFIED                                                                                                                                                                                                                                                    |
| Clean-PATH launch (`PATH=C:\Windows\System32;C:\Windows`) via installed exe `--headless rpc health` | PASS — `appVersion=0.1.0`, `node=v26.15.0`, sidecar `execPath=%LOCALAPPDATA%\Stalcraft Companion\resources\node\node.exe`, `storageDir=%LOCALAPPDATA%\StalcraftCompanion`, dirs `content/media/backups/logs` + `user.db` created                                                                                                               |
| Create + publish Cyrillic guide (`d0b-installer-guide`, title `Гайд установщика`)                   | PASS — `contentHash=sha256:ebc3c0b2…`, published v1 listed                                                                                                                                                                                                                                                                                     |
| Restart (new process)                                                                               | PASS — guide and published version persisted                                                                                                                                                                                                                                                                                                   |
| Uninstall `/S` keeps user data                                                                      | PASS — exe removed, `user.db`/`backups`/`logs`/`media`/`content` preserved in `%LOCALAPPDATA%\StalcraftCompanion`                                                                                                                                                                                                                              |
| Reinstall `/S` reuses previous DB                                                                   | PASS — guide still present, same storageDir                                                                                                                                                                                                                                                                                                    |
| Backup/restore via installed app                                                                    | PASS (6/6 steps, `backup-restore-report.json`): manual online backup → list → verifyLatest restore drill through staging → manual export to external folder (single file, integrity ok) → restore via staging (data reverted to backup state, integrity ok, pre-restore safety backup) → DB writable after restore, `lastRestoreCheck.ok=true` |
| GUI launch smoke (normal windowed start)                                                            | PASS — process alive after 5 s with `sidecar_ready` in installed logs (informational)                                                                                                                                                                                                                                                          |

### Updater E2E (`updater-report.json`: ok=true, 5/5 steps)

| Step                                        | Result                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pre-update state on N=0.1.0                 | PASS — guides `d0b-installer-guide` (v1 published), `d0b-after-restore` (draft); 4 backups                                                                                                                                                                                                |
| Tampered signature rejected                 | PASS — exit 1, `error.code=UPDATE_INSTALL_FAILED`, message `The signature verification failed`; app stayed on 0.1.0, guides intact                                                                                                                                                        |
| Signed N→N+1 install                        | PASS — pre-update backup `pre-update-20261229-193458-858.db` (sha256 `b89ff4fc…`, integrity ok); sidecar shutdown confirmation `{dbClosed:true, drained:true, checkpointed:true, rolledBack:false, ok:true}` before installer launch; app updated to **0.2.0** at the same installed path |
| Data after update                           | PASS — guides identical to pre-update snapshot; 6 backups including verified pre-update backup; `content/media/backups/logs` + `user.db` preserved                                                                                                                                        |
| Downgrade manifest (0.1.0 offered to 0.2.0) | PASS — exit 0, `{ok:true, updated:false, reason:"no_update_or_downgrade_rejected"}`, app stayed 0.2.0, data intact                                                                                                                                                                        |

### Performance (`performance-summary.json`: ok=true; all 6 checks true)

Measured on the hosted runner (4 vCPU, Windows Server 2025, clean `PATH` for
product runs); raw CSV/JSON in artifact `performance/`.

| Metric                                                                                   | Result                                                                                                                                                                                           | Target                   |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| Cold start ×30 (installed exe `--headless rpc health`, launch → first successful health) | median **218.9 ms**, p95 **241.4 ms**, max 241.7 ms; 30/30 ok                                                                                                                                    | p95 ≤2000 ms             |
| Restart probe ×5 (kill sidecar → next successful health after auto-restart)              | median **385 ms**, max **434 ms**, 5/5 ok                                                                                                                                                        | max ≤10,000 ms           |
| Load read (24 readers × 10 = 240 requests, 100 guides/500 versions)                      | p95 **79.3 ms**, median 69.0 ms, max 85.7 ms, 0 failures                                                                                                                                         | p95 ≤500 ms              |
| Load write (8 writers × 15 = 120 draft writes, concurrent with readers)                  | p95 **88.5 ms**, median 67.2 ms, max 92.3 ms, 0 failures                                                                                                                                         | p95 ≤1000 ms             |
| Data integrity under load                                                                | SQLite `integrity_check=ok`; guides=220 (100 seeded + 120 written), versions=620 (500 + 120), perf-write guides=120/120 versions=120/120, lost writes=0, duplicate slugs=0, duplicate versions=0 | zero lost/duplicated     |
| Heartbeat during backup + export + verifyLatest + restore                                | p95 **2.1 ms**, max **2.1 ms**, median 0.29 ms, 19 samples                                                                                                                                       | p95 ≤100 ms, max ≤500 ms |

### Sidecar tests — `node --test sidecar/test` (CI log: 61 tests)

`tests 61`, `pass 61`, `fail 0` (CI duration ~9.36 s). Files (15):
`guard` 7, `sqlite-invariants` 10, `authorizer` 4, `commit-hook` 2,
`lease` 5, `timeout-concurrency` 9, `limits-backpressure` 4, `heartbeat` 1,
`crash-restart` 1, `logging` 1, `shutdown` 2, `config-failure` 1 (D0a suite 47) plus D0b: `d0b-ipc-limits` 5 (exact 4 MiB UTF-8 accepted, +1 byte /
Cyrillic +2 rejected, oversized line + valid line in one chunk, invalid JSON,
missing LF → `INVALID_REQUEST/missing_lf`, bounded discard, oversized
response → `RESPONSE_TOO_LARGE`, production entry has no `test.*`),
`d0b-shutdown` 2 (active tx rollback on expired drain budget + WAL truncate +
confirmed close + no partial write + reopen integrity ok; clean shutdown),
`d0b-backup-restore` 7 (storage layout, 7 daily + 4 weekly rotation, restore
drill, online backup/export/restore/staging/safety backup, corrupt backup
rejection with original DB kept, pre-migration backup for v1 DB, backup
outside active tx (`DB_BUSY` / waits for commit), in-app scheduler).

### Rust tests — `cargo test --locked` (CI log: 8 tests)

`test result: ok. 8 passed; 0 failed; 0 ignored` (~2 s runtime). Tests:
`fake_sidecar_rpc_roundtrip_shutdown_confirmation_and_error_shapes`,
`fake_sidecar_crash_fails_pending_and_restarts_with_backoff`,
`fake_sidecar_missing_entry_and_missing_node_fail_cleanly`,
`request_size_limit_is_checked_before_sending_and_boundary_is_exact`,
`bounded_stdout_parser_rejects_oversized_and_malformed_lines_and_restarts_without_logging_content`
(4 MiB+ stdout flood without LF, invalid JSON / unexpected JSON with secrets,
protocol errors `SIDECAR_PROTOCOL_ERROR` stages `stdout_line_limit` /
`stdout_invalid_json` / `stdout_unexpected_message`, auto-restart, no
secret/stdout content in `app.log`/`sidecar.log`, RPC params not logged),
`shutdown_respects_confirmation_and_kills_only_after_budget` (no-ack fake
sidecar, 350 ms budget → waits, then kill; confirmed fake → clean stop),
`sanitize_sidecar_line_keeps_only_allowlisted_metadata`,
`production_bundled_node_storage_backups_logs_and_restart_persistence`
(real staged bundle + bundled `node.exe` + storage layout + Cyrillic guide +
backups/restore + confirmed shutdown/WAL truncation + sanitized logs + restart
persistence; also verifies `test.execSql` is `METHOD_NOT_FOUND`).

### Production bundle guard (`prod-bundle-report.json`: ok=true)

- `productionEntry=true`, `methods` = 13 production methods,
  `testMethods=[]`, 13 staged `.mjs` files, `violations=[]`.
- No `index.test.mjs`/`test-service.mjs` in the staged or installed bundle; no
  `test.*` RPC names or test-service symbols in staged files; installed bundle
  re-scanned by the installer E2E.

### Local checks (authoring host, Windows 11, Node v26.15.0)

- `node --test sidecar/test`: 61/61 pass locally.
- `pnpm build` (`tsc --noEmit && vite build`): exit 0.
- `node scripts/stage-sidecar.mjs` + `node scripts/check-prod-bundle.mjs`:
  exit 0 (`testMethods: []`).
- `node scripts/fetch-node.mjs`: official Node 26.15.0 zip downloaded and
  SHA-256 matched official `SHASUMS256.txt`; `node.exe` v26.15.0 hash pinned in
  `scripts/node-runtime.json`.
- Manual smoke of staged production bundle under fetched `node.exe` with
  `PATH` cleared: ready/health/guide/backup/verify/restore/`test.execSql`
  denied/confirmed `shutdown_complete` all ok.
- Rust compilation and NSIS build are **not possible on the authoring host**
  (host `x86_64-pc-windows-gnu` without a C linker); those steps ran only in
  GitHub Actions `windows-latest` and are reported above.

## BLOCKED / NOT VERIFIED

- **BLOCKED — production update signing**: no production private key exists in
  the repository or CI (`TAURI_SIGNING_PRIVATE_KEY` production secret not
  available). The committed updater public key has no usable private key;
  N→N+1 was verified only with an ephemeral CI test signing key. Production
  updates cannot be signed/published with the current repository state.
- **BLOCKED — Authenticode code signing**: installer/exe are not Authenticode
  signed (no certificate/signing service configured); SmartScreen reputation
  not evaluated.
- **NOT VERIFIED — clean Windows 11 VM**: all Windows results are from hosted
  `windows-latest` (Windows Server 2025 image with preinstalled Node, Rust,
  Python, Docker, WebView2), not a clean Windows 11 VM.
- **NOT VERIFIED — WebView2 absence**: the runner already has WebView2
  158.0.4370.61; the embedded-bootstrapper download/install path on a machine
  without WebView2 was not exercised. Offline WebView2 installer not used
  (>60 MiB target).
- **NOT VERIFIED — interactive GUI flows**: automated E2E drives the installed
  exe via `--headless` RPC (same binary/resources/storage/updater); only a
  short normal windowed launch smoke is recorded. No UI click-through.
- **Known functional limits**: `REQUEST_TIMEOUT` remains a response deadline,
  not cancellation (no idempotency keys; a timed-out write can still commit);
  deferred checks are JS checks inside the DB actor; `content_hash` is an
  integrity digest, not a signature; backups rely on the app being used daily
  for the 24 h RPO (scheduler runs shortly after startup and hourly);
  `test-service.mjs`/`index.test.mjs` remain in the repo for CI but are not in
  the production bundle; installer size/timestamp metadata may vary slightly
  between builds (Node binary is pinned by SHA-256).

## PR

- Draft PR #52: https://github.com/DitrixZogo4/stalcraft-100-companion/pull/52
  (base `spike/d0a-tauri-sidecar-sqlite`, head
  `spike/d0b-windows-installer`). Must remain Open / Draft / Unmerged; `main`
  unchanged; Gate B not opened.
