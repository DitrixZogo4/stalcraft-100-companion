# D0b — Results (Windows installer, bundled Node, backups, updater, performance)

Branch: `spike/d0b-windows-installer` (Draft PR #52 → base
`spike/d0a-tauri-sidecar-sqlite`, **not `main`**).
Base/starting SHA: `18fe8a68458e65232516becba36e5cbe16957fdb`.
Starting SHA of the fail-closed follow-up (review #6550698520):
`78711973d08319a02ac98afb935ff6a0d0580400`.
Starting SHA of this final strict-ACK follow-up (review #6551331324):
`76beed201ffb7572ed8cef023a64c4db84c61e3a`.

Verified code commit for this report:
`85a8b5b1d7b7bcd7ea18e53902b82ec45682d689` (strict mandatory shutdown ACK
schema, 48 invalid-ACK cases, updater control-path coverage).

Previous fail-closed remediation commits on the same branch:
`aab9c93a4755425b428ce51a389a93330e70eed1` (DB actor/Node/Rust/updater
fail-closed implementation) and
`6d1efd4138c3e601ee65e6450a32bac69431ffde` (`Option<String>` updater notes fix).

All numbers below come from the D0b workflow run on the exact code commit
`85a8b5b1d7b7bcd7ea18e53902b82ec45682d689` (push #16 / PR #17). The final docs
commit changes only `README.md`, `INSTALLER.md` and this `RESULTS.md`, and is
re-verified by the same workflow on the final HEAD (run IDs are in the PR checks
and final report).

## Strict shutdown ACK schema remediation (review #6551331324)

`validate_shutdown_ack()` now enforces a complete mandatory contract; missing
fields are never treated as optional:

- **Required true flags**: `ok`, `dbClosed`, `checkpointed`, `drained`,
  `actorOk` must all be exactly JSON `true`.
- **Rollback contract**: `rollbackAttempted`, `rollbackSucceeded` and
  `rolledBack` are all mandatory booleans and must be mutually consistent:
  either all `false` (no rollback was needed) or all `true` (rollback was
  attempted and succeeded). Any contradiction is rejected (`ack_rollback_failed`
  or `ack_rollback_inconsistent`).
- **Mandatory error fields**: `closeError`, `rollbackError`,
  `checkpointError` must each be present and exactly `null`; `errors` must be
  present and a strictly empty array.
- **Mandatory checkpoint metadata**: `checkpoint` must be present and an
  object; `busy` must be an unsigned integer equal to `0`; `checkpointed` and
  `log` must be present unsigned integers and equal; missing values or wrong
  types are rejected (`ack_checkpoint_missing`, `ack_checkpoint_not_object`,
  `ack_checkpoint_busy_invalid` / `_not_zero`,
  `ack_checkpoint_checkpointed_invalid`, `ack_checkpoint_log_invalid`,
  `ack_checkpoint_incomplete`).

Compatibility and verification:

- **Node → Rust**: Node `bootstrap.mjs` already emitted every required field,
  including `actorOk`, all three rollback booleans, explicit null error fields,
  `errors: []` and `checkpoint: {busy, log, checkpointed}`. No Node source
  weakening or format change was needed; Node tests now also assert the
  `checkpoint` metadata (`busy === 0`, numeric `log` and
  `checkpointed === log`).
- **Real production bundle**: the Rust integration test
  `production_bundled_node_storage_backups_logs_and_restart_persistence` runs
  the real staged production bundle + bundled `node.exe`, asserts the full
  ack fields and checkpoint metadata, and calls `validate_shutdown_ack()` on the
  real `last_shutdown()` frame with `Ok(())`.
- **Negative tests**: `negative_ack_cases()` has **48** invalid ACK cases:
  missing/false/wrong-type `ok`, `dbClosed`, `checkpointed`, `drained`,
  `actorOk`; missing/false/wrong-type `rollbackAttempted`,
  `rollbackSucceeded`, `rolledBack` and all inconsistent combinations; missing
  and non-null `closeError`/`rollbackError`/`checkpointError`; missing/non-array/
  non-empty `errors`; missing/non-object `checkpoint`; missing/wrong-type/
  negative/non-zero `busy`; missing/wrong-type `checkpointed` and `log`;
  `checkpointed != log` in both directions; and an incomplete message with only
  `ok:true`.

Rust tests (`src-tauri/tests/sidecar_tests.rs`, 13 tests): strict validator edge
cases; fake sidecars for every negative ACK; valid no-rollback and successful
rollback ACKs; the real updater control path (48 invalid ACK cases + missing
ACK = **49 failing shutdown cases**, then valid ACK).

Each invalid ACK case is checked through the real supervisor for all six
conditions: `shutdown_confirmed=false`, `shutdown_rejected=true`, state
`shutdown_failed`, raw ACK preserved in `last_shutdown()`, no success log, and
`sidecar_shutdown_rejected` present. Each of the 49 failing updater control-path
cases returns `PRE_UPDATE_SHUTDOWN_FAILED`, invokes the install closure **0
times**, keeps the modeled installed version at `0.1.0`, and leaves shutdown
unconfirmed. The positive control path (complete valid ACK, successful rollback
when required, complete checkpoint metadata) invokes the install closure exactly
once.

## Fail-closed shutdown remediation (review #6550698520)

Implemented behaviour:

- **DB actor (`db-actor.mjs`)** — `closeDatabase()` no longer swallows ROLLBACK,
  WAL checkpoint or `db.close()` errors. It reports explicit `closed`,
  `rollbackAttempted`, `rollbackSucceeded`, `rolledBack`, `checkpointed`,
  `checkpoint`, `closeError`, `rollbackError`, `checkpointError`, `errors` and
  `ok`; original error messages and SQLite diagnostic code (`SQLITE_IOERR` /
  `sqliteCode: 10` in fault tests) are preserved. `ok=true` requires a closed
  connection, successful rollback when one was attempted, a complete
  TRUNCATE checkpoint and no errors. Managed `configureFaults` faults are
  rejected as `UNKNOWN_OP` unless the test entry explicitly opts in.
- **Node shutdown (`bootstrap.mjs`)** — `shutdown_complete.ok=true` only when
  `dbClosed && drained && checkpointed && rollback succeeded when attempted &&
actor ok && no close-stage errors`. Partial success (for example expired
  drain with a safely closed DB) emits `ok:false` and exits with code 1.
- **Rust supervisor (`sidecar.rs`)** — `validate_shutdown_ack()` enforces the
  complete mandatory contract described below. Invalid/incomplete acks are
  preserved in `last_shutdown()`, keep `shutdown_confirmed=false`, set
  `shutdown_rejected=true`, log `sidecar_shutdown_rejected` (never the success
  event), stop waiting immediately, and end in state `shutdown_failed`.
  A valid ack with `rolledBack=true`, `rollbackAttempted=true`,
  `rollbackSucceeded=true` and complete checkpoint metadata is accepted.
- **Updater control path (`lib.rs`)** — `finish_prepared_install()` (the exact
  path called by `run_headless_update()`) shuts down the sidecar, requires
  `manager.shutdown_confirmed()` plus a fully valid ack, and only then prints
  `stage:"installing"` and invokes the install closure containing
  `update.download_and_install(...)`. Any failure returns
  `PRE_UPDATE_SHUTDOWN_FAILED` before installer launch.

### Negative and positive tests for the review (A–J)

Node tests (`sidecar/test/d0b-shutdown.test.mjs`, 6 tests): expired drain with
successful rollback now has `ok=false`, exit 1, rollback/checkpoint/close still
verified, no uncommitted data; injected ROLLBACK error, injected WAL checkpoint
error and injected `db.close()` error each emit `ok=false` with preserved
stage/code/sqliteCode, exit 1, keep committed data readable and pass
`PRAGMA integrity_check` after reopening; `configureFaults` is rejected on a
default `DbClient`.

Rust tests (`src-tauri/tests/sidecar_tests.rs`, 13 tests total): strict
validator edge cases; fake sidecars for 48 negative ACK cases; valid rollback
ACK; real updater control path (48 malformed/incomplete/inconsistent ACKs +
missing ACK = 49 failing cases, then valid ACK).

| Item | Scenario                                                 | Evidence / result                                                                                                                                                                                                                                                                                      |
| ---- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A    | `shutdown_complete.ok=false`                             | Rust fake-sidecar case `ok_false` → rejected (`ack_ok_not_true`), `shutdown_confirmed=false`, state `shutdown_failed`, rejection logged, no success log                                                                                                                                                |
| B    | `dbClosed=false`                                         | case `db_closed_false` → rejected (`ack_db_closed_not_true`) with same fail-closed supervisor state                                                                                                                                                                                                    |
| C    | `checkpointed=false`                                     | case `checkpointed_false` → rejected (`ack_checkpointed_not_true`)                                                                                                                                                                                                                                     |
| D    | `drained=false`                                          | case `drained_false` → rejected (`ack_drained_not_true`); Node expired-drain test also reports `ok=false` and exit 1                                                                                                                                                                                   |
| E    | ROLLBACK returns error                                   | Node fault injection: `rollbackError.stage=rollback`, `code=SQLITE_IOERR`, `sqliteCode=10`; `rollbackAttempted=true`, `rollbackSucceeded=false`, `rolledBack=false`, `ok=false`, exit 1; committed guide survives, uncommitted row removed, reopened DB `integrity_check=ok`                           |
| F    | WAL checkpoint returns error                             | Node fault injection: `checkpointed=false`, `checkpointError.stage=checkpoint`, `code=SQLITE_IOERR`, `sqliteCode=10`, `ok=false`, exit 1; reopened DB readable and `integrity_check=ok`                                                                                                                |
| G    | Incomplete/incorrect updater ack                         | `updater_control_path_fails_closed_and_never_calls_install_on_any_failed_shutdown`: malformed/incomplete/inconsistent acks and missing ack all return `PRE_UPDATE_SHUTDOWN_FAILED`; install closure count is 0                                                                                         |
| H    | `download_and_install` not called on any failed shutdown | The only production call to `update.download_and_install` is inside the closure passed to `finish_prepared_install`; in all 49 failing control-path cases (48 invalid ACKs + missing ACK) the closure is invoked 0 times and the modeled installed version sentinel stays `0.1.0`                      |
| I    | Positive close/checkpoint/ack then N→N+1                 | `updater_control_path_installs_once_after_valid_shutdown_and_checkpoint`: valid ack → install closure called exactly once, sentinel becomes `0.2.0`; real CI updater E2E passed N→N+1 with the complete `sidecarShutdown` ack (below)                                                                  |
| J    | Failed update leaves version/DB/backup safe              | Control-path failure leaves installed version `0.1.0` untouched (install closure never called); Node fault tests reopen the DB and pass `PRAGMA integrity_check`; real tampered-signature rejection left app on `0.1.0` and created a post-rejection manual backup with `integrity:"ok"` (`e91ff708…`) |

**Updater never starts installation after an unsuccessful shutdown**: all 48
invalid/incomplete ACK cases plus the no-ACK case (49 total) return
`PRE_UPDATE_SHUTDOWN_FAILED` before the install closure, so no
`download_and_install` / NSIS installer is launched and the original version
remains installed. The strict validator also rejects any ACK missing `actorOk`,
`rolledBack`, `closeError`, `rollbackError`, `checkpointError`, `errors`,
`checkpoint`, or any `checkpoint` metadata field (`busy`, `checkpointed`,
`log`), as well as wrong types and inconsistent rollback combinations.

## Environment (hosted CI runner — NOT a clean Windows 11 VM)

| Item                     | Value                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runner                   | GitHub-hosted `windows-latest`, image `win25-vs2026 20261213.340.1` (Windows Server 2025 Datacenter, NT 10.0.26100)                                                                        |
| CPU / RAM                | 4 vCPU (AMD EPYC 9V74 80-Core host), 16,379 MiB                                                                                                                                            |
| CI tooling Node / pnpm   | v26.15.0 / 12.29.0                                                                                                                                                                         |
| Rust                     | rustc 1.101.0 (4fe83d837 2026-12-22), cargo 1.101.0 (6b5fa4792 2026-12-16), stable MSVC                                                                                                    |
| WebView2 runtime present | 158.0.4370.61 (hosted runner has WebView2; absence path NOT VERIFIED)                                                                                                                      |
| Bundled Node.js runtime  | official Node 26.15.0 win-x64 (`node-v26.15.0-win-x64.zip`, 41,178,511 bytes, SHA-256 `879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53`, official `SHASUMS256.txt` match) |
| Bundled `node.exe`       | 99,943,752 bytes, SHA-256 `0f5adbd4ce3862a1e2105a32f0eeef8343ce57292547ca2e41b2f82ffb86dc73`, `--version` = `v26.15.0`                                                                     |

## CI runs (D0b workflow, final strict-ACK code `85a8b5b`)

- Workflow: `.github/workflows/d0b-windows-installer.yml` (`D0b Windows Installer`).
- **Push run #16 — ID `52613507063`**, head
  `85a8b5b1d7b7bcd7ea18e53902b82ec45682d689`, event `push` —
  **completed / success**, **26/26 steps success**.
- **PR run #17 — ID `52613515150`**, same head, event `pull_request` —
  **completed / success**, **26/26 steps success**.
- Artifact **`d0b-windows-artifacts`** — ID **`18185265007`**,
  **94,325,071 bytes**, not expired; downloaded and inspected. Contains
  `StalcraftCompanion-setup.exe` (N=0.1.0), `installer-0.2.0/StalcraftCompanion-setup.exe`
  (N+1, test-signed), logs, reports, performance CSV/JSON, `SHA256SUMS.txt`,
  versions/trees.

### Installers produced and verified

| Artifact                                                   | Bytes      | MiB   | SHA-256                                                            | Updater signature                |
| ---------------------------------------------------------- | ---------- | ----- | ------------------------------------------------------------------ | -------------------------------- |
| `StalcraftCompanion-setup.exe` (N=0.1.0)                   | 31,441,670 | 29.99 | `0be9e531ad6f134a22bafc87146402c9ea43fcb201fc97296c760fc0eeab2319` | `.sig` present (452 B, test key) |
| `installer-0.2.0/StalcraftCompanion-setup.exe` (N+1=0.2.0) | 31,436,227 | 29.98 | `1c608f7d53d7dc84994cf6e7a69f0a76ac888253726d1797af5104480fa0948e` | `.sig` present (452 B, test key) |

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

| Step                                        | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pre-update state on N=0.1.0                 | PASS — guides `d0b-installer-guide` (v1 published), `d0b-after-restore` (draft); 4 backups                                                                                                                                                                                                                                                                                                                                                                                |
| Tampered signature rejected                 | PASS — exit 1, `error.code=UPDATE_INSTALL_FAILED`, message `The signature verification failed`; app stayed on 0.1.0, guides intact; post-rejection manual backup `manual-20261229-211114-906.db` created with `integrity:"ok"` (sha256 `e91ff708…`)                                                                                                                                                                                                                       |
| Signed N→N+1 install                        | PASS — pre-update backup `pre-update-20261229-211115-269.db` (sha256 `e91ff708…`, integrity ok); complete strict sidecar ack `{ok:true, dbClosed:true, drained:true, rolledBack:false, rollbackAttempted:false, rollbackSucceeded:false, checkpointed:true, checkpoint:{busy:0, log:0, checkpointed:0}, closeError:null, rollbackError:null, checkpointError:null, errors:[], actorOk:true}` before installer launch; app updated to **0.2.0** at the same installed path |
| Data after update                           | PASS — guides identical to pre-update snapshot; 7 backups including verified pre-update backup; `content/media/backups/logs` + `user.db` preserved                                                                                                                                                                                                                                                                                                                        |
| Downgrade manifest (0.1.0 offered to 0.2.0) | PASS — exit 0, `{ok:true, updated:false, reason:"no_update_or_downgrade_rejected"}`, app stayed 0.2.0, data intact                                                                                                                                                                                                                                                                                                                                                        |

### Performance (`performance-summary.json`: ok=true; all 6 checks true)

Measured on the hosted runner (4 vCPU AMD EPYC 9V74, Windows Server 2025,
clean `PATH` for product runs); raw CSV/JSON in artifact `performance/`.

| Metric                                                                                   | Result                                                                                                                                                                                           | Target                   |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| Cold start ×30 (installed exe `--headless rpc health`, launch → first successful health) | median **285.9 ms**, p95 **346.1 ms**, max 362.4 ms; 30/30 ok                                                                                                                                    | p95 ≤2000 ms             |
| Restart probe ×5 (kill sidecar → next successful health after auto-restart)              | median **477 ms**, max **499 ms**, 5/5 ok                                                                                                                                                        | max ≤10,000 ms           |
| Load read (24 readers × 10 = 240 requests, 100 guides/500 versions)                      | p95 **317.6 ms**, median 108.1 ms, max 318.4 ms, 0 failures                                                                                                                                      | p95 ≤500 ms              |
| Load write (8 writers × 15 = 120 draft writes, concurrent with readers)                  | p95 **310.3 ms**, median 107.5 ms, max 317.9 ms, 0 failures                                                                                                                                      | p95 ≤1000 ms             |
| Data integrity under load                                                                | SQLite `integrity_check=ok`; guides=220 (100 seeded + 120 written), versions=620 (500 + 120), perf-write guides=120/120 versions=120/120, lost writes=0, duplicate slugs=0, duplicate versions=0 | zero lost/duplicated     |
| Heartbeat during backup + export + verifyLatest + restore                                | p95 **0.449 ms**, max **0.472 ms**, median 0.322 ms, 23 samples                                                                                                                                  | p95 ≤100 ms, max ≤500 ms |

### Sidecar tests — `node --test sidecar/test` (CI log: 65 tests)

`tests 65`, `pass 65`, `fail 0` (CI duration ~10.44 s). Files (15):
`guard` 7, `sqlite-invariants` 10, `authorizer` 4, `commit-hook` 2,
`lease` 5, `timeout-concurrency` 9, `limits-backpressure` 4, `heartbeat` 1,
`crash-restart` 1, `logging` 1, `shutdown` 2, `config-failure` 1 (D0a suite 47) plus D0b: `d0b-ipc-limits` 5 (exact 4 MiB UTF-8 accepted, +1 byte /
Cyrillic +2 rejected, oversized line + valid line in one chunk, invalid JSON,
missing LF → `INVALID_REQUEST/missing_lf`, bounded discard, oversized
response → `RESPONSE_TOO_LARGE`, production entry has no `test.*`),
`d0b-shutdown` 6 (expired drain fail-closed with successful rollback + WAL
truncate + no partial write + reopen integrity ok; clean shutdown; injected
ROLLBACK failure with preserved diagnostics + DB recovery; injected WAL
checkpoint failure + DB recovery; injected `db.close()` failure + DB recovery;
fault-injection API disabled for default actor),
`d0b-backup-restore` 7 (storage layout, 7 daily + 4 weekly rotation, restore
drill, online backup/export/restore/staging/safety backup, corrupt backup
rejection with original DB kept, pre-migration backup for v1 DB, backup
outside active tx (`DB_BUSY` / waits for commit), in-app scheduler).

### Rust tests — `cargo test --locked` (CI log: 13 tests)

`test result: ok. 13 passed; 0 failed; 0 ignored` (4.41 s runtime). Tests:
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
sidecar, 350 ms budget → waits, then kill; confirmed fake → clean stop; state
`shutdown_failed`),
`sanitize_sidecar_line_keeps_only_allowlisted_metadata`,
`production_bundled_node_storage_backups_logs_and_restart_persistence`
(real staged bundle + bundled `node.exe` + storage layout + Cyrillic guide +
backups/restore + complete strict shutdown ack/WAL truncation + sanitized logs +
restart persistence; asserts checkpoint metadata and calls
`validate_shutdown_ack(&shutdown) == Ok(())` on the real Node frame; also
verifies `test.execSql` is `METHOD_NOT_FOUND`),
`validate_shutdown_ack_rejects_non_object_and_inconsistent_rollback_flags`
(non-object, inconsistent rollback flags, wrong types, missing `actorOk`,
invalid checkpoint `busy`/count, plus valid no-rollback and successful-rollback
ACKs),
`fake_sidecar_negative_or_incomplete_shutdown_ack_is_rejected_fail_closed`
(**48** negative/incomplete/wrong-type/contradictory ACK cases; for each: raw
ACK preserved, `shutdown_confirmed=false`, `shutdown_rejected=true`, state
`shutdown_failed`, rejection logged and never logged as success, immediate
termination, `last_error` records rejection),
`fake_sidecar_valid_ack_with_successful_rollback_is_accepted`,
`updater_control_path_fails_closed_and_never_calls_install_on_any_failed_shutdown`
(**48** malformed/incomplete/inconsistent ACKs + missing ACK = 49 failing cases;
each returns `PRE_UPDATE_SHUTDOWN_FAILED`, install closure called 0 times,
installed version untouched, shutdown unconfirmed),
`updater_control_path_installs_once_after_valid_shutdown_and_checkpoint`
(install closure called exactly once after complete valid ACK).

### Production bundle guard (`prod-bundle-report.json`: ok=true)

- `productionEntry=true`, `methods` = 13 production methods,
  `testMethods=[]`, 13 staged `.mjs` files, `violations=[]`.
- No `index.test.mjs`/`test-service.mjs` in the staged or installed bundle; no
  `test.*` RPC names or test-service symbols in staged files; installed bundle
  re-scanned by the installer E2E.

### Local checks (authoring host, Windows 11, Node v26.15.0)

- `node --test sidecar/test`: 65/65 pass locally (before CI; includes the
  strengthened checkpoint-metadata assertions and fail-closed shutdown tests).
- `node scripts/stage-sidecar.mjs` + `node scripts/check-prod-bundle.mjs`:
  exit 0 (`testMethods: []`, `violations: []`).
- `pnpm build`, Rust tests, NSIS builds, installer/backup/updater E2E and
  performance ran in GitHub Actions `windows-latest` (run #16/#17 above).
- Rust compilation and NSIS build are **not possible on the authoring host**
  (host `x86_64-pc-windows-gnu` without a C linker / `dlltool`).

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
