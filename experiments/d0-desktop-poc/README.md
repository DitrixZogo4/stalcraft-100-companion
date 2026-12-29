# Stalcraft Companion — Desktop D0b (isolated experiment)

D0b turns the D0a proof of concept into a real, installable Windows x64
product: a **Tauri 2 NSIS installer** with an official **bundled Node.js
26.15.0** runtime, a staged **production sidecar** (`node:sqlite` DB actor,
JSONL stdio RPC), persistent user storage under
`%LOCALAPPDATA%\StalcraftCompanion\`, SQLite online backup/restore and a
**signed Tauri updater** verified end-to-end from version N to N+1.

> **Status:** isolated experiment on `spike/d0b-windows-installer` (Draft PR to
> the D0a spike branch `spike/d0a-tauri-sidecar-sqlite`, **not `main`**). Only
> `experiments/d0-desktop-poc/**` and `.github/workflows/d0b-windows-installer.yml`
> are changed. Gate B is not opened; `main`, `apps/*`, `packages/*` and
> PR #46/#50/#51 are untouched. See [Known limitations](#known-limitations).

## What D0b delivers

- **Real NSIS installer** — `bundle.active=true`, `targets: ["nsis"]`,
  `installMode: currentUser` (per-user install in `%LOCALAPPDATA%\Stalcraft Companion\`,
  no admin rights), LZMA compression, WebView2 `embedBootstrapper`.
  Artifact name: `StalcraftCompanion-setup.exe` (~30 MiB, target ≤60 MiB).
- **Bundled Node.js 26.15.0 win-x64** — fetched from nodejs.org, SHA-256
  verified against official `SHASUMS256.txt` and pinned
  `scripts/node-runtime.json`; only `<resources>/node/node.exe` is used in
  production with `PATH` cleared. No system Node lookup, no `D0A_NODE_BIN`
  override in production.
- **Persistent storage** — Rust resolves
  `%LOCALAPPDATA%\StalcraftCompanion\` (`user.db`, `content/`, `media/`,
  `backups/`, `logs/`) with no TEMP fallback and passes it via `--storage`.
  Uninstall keeps user data; reinstall reuses the previous database.
- **Hardened fail-closed shutdown** — unified grace budget (Rust 10 s; Node
  drains ≤5 s then rolls back any active lease, runs
  `PRAGMA wal_checkpoint(TRUNCATE)`, closes SQLite and reports explicit
  `closed/rollbackAttempted/rollbackSucceeded/checkpointed/closeError/ok` plus
  per-stage errors). Node emits `shutdown_complete.ok=true` only when drained,
  rollback (if attempted), checkpoint, close and actor checks all succeeded;
  partial success exits non-zero. Rust enforces the complete mandatory ACK
  schema before setting `shutdown_confirmed`: exact `true` for `ok`, `dbClosed`,
  `checkpointed`, `drained` and `actorOk`; mandatory booleans
  `rollbackAttempted`, `rollbackSucceeded`, `rolledBack` that must be all
  `false` or all `true`; mandatory `closeError`/`rollbackError`/
  `checkpointError` present and exactly `null`; mandatory strictly empty
  `errors` array; and mandatory `checkpoint` object with `busy == 0`,
  `checkpointed == log`, both unsigned integers. Missing fields are never
  skipped as optional. Invalid/incomplete acks are kept for diagnostics, logged
  as `sidecar_shutdown_rejected` (never success), stop the wait immediately and
  leave state `shutdown_failed`. New RPCs are rejected
  while shutting down; stdin is closed after active writers release it; kill
  happens only on grace expiry or after an explicit rejection.
- **Hardened IPC** — 4 MiB UTF-8 limit per JSONL line excluding LF, checked by
  Rust before sending and enforced by bounded streaming parsers on both sides
  (Node stdin and Rust stdout). Oversized input is discarded up to the next LF
  without unbounded buffering; protocol violations (oversized/unterminated/
  invalid JSON/malformed stdout) fail pending calls with
  `SIDECAR_PROTOCOL_ERROR` and restart the sidecar. Unexpected stdout/stderr
  content is never logged.
- **Payload-free sanitized logs** — Rust keeps only allowlisted metadata from
  sidecar stderr in `<storage>/logs/sidecar.log`, writes its own metadata
  events to `logs/app.log`, and never logs RPC params/results/guide data.
- **Production/test RPC split** — production entry (`sidecar/src/index.mjs`)
  registers 13 production methods only; test-only handlers live in
  `test-service.mjs` + `index.test.mjs`, are excluded from the staged bundle
  and verified absent by `scripts/check-prod-bundle.mjs` against the real
  staged production bundle (and again against the installed bundle in E2E).
- **Backup / restore** — SQLite online backup API inside the DB actor, always
  outside an active user transaction; single-file validated backups; daily +
  weekly scheduler with **7 daily + 4 weekly** rotation; pre-update,
  pre-restore, pre-migration and manual backups; weekly restore drill through a
  staging copy (`restore-check.json`); manual export to an external folder;
  restore via staging file with validation, pre-restore safety backup and
  original-database preservation on failure.
- **Updater (fail-closed)** — `tauri-plugin-updater` with signature
  verification; real N=0.1.0 → N+1=0.2.0 update verified in CI with an
  ephemeral test key: tampered signature rejected, downgrade rejected,
  pre-update backup created. Before `download_and_install` the updater requires
  `manager.shutdown_confirmed()` and a fully valid strict-schema shutdown ACK
  (all mandatory true flags, consistent rollback flags, null error fields,
  empty `errors`, complete `checkpoint` metadata with `busy==0` and
  `checkpointed==log`); otherwise it returns `PRE_UPDATE_SHUTDOWN_FAILED`
  without launching the installer and keeps the current version, database and
  backup. Guides, media, content and backups are preserved across a successful
  update.
- **Performance suite** — 30 cold starts, restart probe, load test (100 guides,
  500 versions, 32 clients: 24 readers + 8 writers), heartbeat latency during
  backup/export/verify/restore; results as CSV/JSON (see `RESULTS.md`).
- **CI** — `.github/workflows/d0b-windows-installer.yml` on hosted
  `windows-latest` (NOT a clean Windows 11 VM): checks Node version/hash,
  sidecar tests, IPC/shutdown regressions, frontend build, Rust tests, NSIS
  build, setup.exe presence, bundled Node presence, absence of test-only RPCs,
  install/launch clean-PATH/create guide/restart, uninstall/reinstall data
  preservation, backup/restore, updater N→N+1, performance, checksums.

## Architecture

```
React/Vite SPA (13 production RPCs via invoke("rpc"))
  └─ Tauri commands rpc()/sidecar_status()  →  Rust shell (src-tauri/src/lib.rs)
        ├─ resolve_storage_dir(): %LOCALAPPDATA%\StalcraftCompanion\{user.db,content,media,backups,logs}  (no fallback)
        ├─ storage logs: app.log (Rust events), sidecar.log (sanitized sidecar metadata)
        ├─ headless CLI: --headless rpc <method> <params.json> | update <endpoint> | restart-probe | version
        └─ SidecarManager (sidecar.rs)
              ├─ spawns <resources>/node/node.exe <resources>/sidecar/index.mjs --storage <dir> --app-version <ver>  (PATH="")
              ├─ bounded stdout parser (4 MiB/line), 4 MiB request pre-check, SIDECAR_PROTOCOL_ERROR + restart
              ├─ sanitized stderr → logs/sidecar.log; app events → logs/app.log
              └─ shutdown: reject new RPC → close stdin after writers → wait ≤10 s for shutdown_complete + exit → kill only on expiry
Node 26.15.0 sidecar (production bundle, zero runtime npm dependencies)
  ├─ bootstrap.mjs / index.mjs (production)  |  index.test.mjs + test-service.mjs (dev/CI only, never staged)
  ├─ rpc-router.mjs: bounded streaming stdin splitter, queue/backpressure, REQUEST_TIMEOUT = response deadline only
  ├─ guides-service.mjs (draft→in_review→published), backup-service.mjs (online backup/restore scheduler)
  ├─ db-client.mjs: FIFO lease gate + AsyncLocalStorage + per-tx ticket; db-actor.mjs: worker owning node:sqlite
  │     WAL, foreign_keys, recursive_triggers=ON, trusted_schema=OFF, authorizer allow-list,
  │     UUID lease tokens checked inside actor, deferred beforeCommit checks (probe → content_hash → snapshot refs),
  │     online backup API, validateFile, atomic restoreFromStaging, close (rollback + wal_checkpoint(TRUNCATE))
  └─ migrations v2: guides slice + app_meta (pre-migration backup for v1 databases)
```

### Invariant layers (unchanged from D0a + D0b additions)

| Layer                                         | Where                                        | What it stops                                                                                                                                                                                                                        |
| --------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. JS SQL guard                               | `sql-guard.mjs` (re-run in actor)            | Multi-statement SQL, `PRAGMA`, `ATTACH`/`DETACH`, `VACUUM`, DDL, transaction control, `REPLACE` / `OR REPLACE`, malformed SQL                                                                                                        |
| 2. SQLite authorizer                          | `db-actor.mjs`                               | With guard bypassed: only SELECT/READ/FUNCTION/INSERT/UPDATE/DELETE in service mode; everything else `SQL_FORBIDDEN`                                                                                                                 |
| 3. Schema constraints + builtin-only triggers | `migrations.mjs`                             | Append-only `source_revisions`/`guide_version_items`, immutability and status machine for `guide_versions`, CHECK/FK/UNIQUE; builtins only (`trusted_schema=OFF`)                                                                    |
| 4. Deferred commit checks                     | `deferred-checks.mjs` in actor before COMMIT | `test_commit_probe_no_fail` (test-only), `guide_version_content_hash_match` (SHA-256 of exact snapshot for every version incl. drafts), `guide_version_snapshot_items_match_trg`; failure rolls back and invalidates the lease token |
| 5. IPC limits                                 | `rpc-router.mjs` + `sidecar.rs`              | Request/response >4 MiB, unterminated lines, invalid JSON, malformed protocol messages; bounded memory, structured errors, safe restart                                                                                              |
| 6. Production bundle guard                    | `scripts/check-prod-bundle.mjs` + E2E        | Any `test.*` method/file/symbol in the staged or installed production bundle                                                                                                                                                         |

### Transaction lease, timeout and content_hash (D0a invariants preserved)

- Actor-owned random UUID `leaseToken` from `txBegin`; required for every
  `tx.read/write`, `txCommit`, `txRollback`; validated inside the actor;
  invalidated on commit, rollback and failed commit. Closed client `tx` handle
  → `DB_LEASE_EXPIRED` (`client_handle_closed`); stale/foreign tokens →
  `DB_LEASE_EXPIRED` (`no_active_lease` / `token_mismatch` /
  `missing_lease_token`). FIFO gate, `AsyncLocalStorage`, nested-transaction
  ban and `BEGIN IMMEDIATE` unchanged.
- `REQUEST_TIMEOUT` is a **response deadline, not cancellation**: a timed-out
  handler keeps its `inflight` slot, active id and `running` entry until its
  promise really settles; late results are suppressed; the router never
  retries automatically. A timed-out write may still commit later.
- `content_hash = "sha256:" + SHA-256(UTF-8 bytes of exact content_snapshot)`
  (64 lowercase hex), computed by `content-hash.mjs` for both service writes
  and the actor's deferred check for **all** versions including drafts.

## Storage layout (production)

Rust resolves `app.path().local_data_dir()` and creates:

```
%LOCALAPPDATA%\StalcraftCompanion\
├─ user.db (+ transient -wal/-shm; WAL truncated on confirmed shutdown)
├─ content\
├─ media\
├─ backups\
│  ├─ daily-YYYY-MM-DD.db        (keep 7 newest)
│  ├─ weekly-YYYY-Www.db         (keep 4 newest)
│  ├─ manual-*.db                (keep 10 newest)
│  ├─ pre-update-*.db / pre-restore-*.db / pre-migration-*.db  (keep 5 each)
│  └─ restore-check.json         (weekly restore drill result)
└─ logs\
   ├─ app.log         (Rust metadata-only JSON lines)
   └─ sidecar.log     (sanitized sidecar metadata-only JSON lines)
```

No TEMP fallback exists: if the storage path cannot be resolved or written,
startup fails with a structured error. The installed program lives in
`%LOCALAPPDATA%\Stalcraft Companion\` (with `resources\node\node.exe` and
`resources\sidecar\*.mjs`); uninstall removes program files but leaves
`%LOCALAPPDATA%\StalcraftCompanion\` intact.

## RPC protocol (JSONL over stdio)

- **Ready**: `{"type":"ready","protocol":1,"pid":...,"node":"v26.15.0","execPath":...,"sqlite":...,"appVersion":...,"dbPath":...,"storageDir":...,"backupsDir":...,"pragmas":{...},"migrations":{...},"rpcTimeoutMs":10000,"shutdownDrainMs":5000}`
- **Shutdown confirmation** (last stdout frame): `{"type":"shutdown_complete","ok":true,"reason":"stdin_end","dbClosed":true,"drained":true,"rolledBack":false,"rollbackAttempted":false,"rollbackSucceeded":false,"checkpointed":true,"checkpoint":{"busy":0,"log":0,"checkpointed":0},"closeError":null,"rollbackError":null,"checkpointError":null,"errors":[],"actorOk":true}`. `ok=true` requires every mandatory condition; on failure the same frame carries `ok:false`, stage errors/codes and the process exits 1. Rust accepts only a fully valid ack as `shutdown_confirmed`.
- **Request/Response/Error**: as in D0a (`id`, `method`, `params` →
  `ok:true,result` or `ok:false,error:{code,message,details}`).
- **Limits**: 4 MiB UTF-8 per line excluding LF on both directions; FIFO queue
  256 items / 8 MiB queued bytes (`maxQueuedBytes` hard admission bound);
  64 in-flight; stdin paused at 1 MiB queued and resumed at 256 KiB; response
  deadline default 10 s (`D0A_RPC_TIMEOUT_MS`, 50..60000, shown in ready).
  Unknown method → `METHOD_NOT_FOUND`; malformed/oversized/unterminated input →
  structured error (`REQUEST_TOO_LARGE`, `INVALID_JSON`, `INVALID_REQUEST`
  with `missing_lf`); duplicate outstanding id → `DUPLICATE_REQUEST_ID`
  (`id:null`); queue overflow → `OVERLOADED`; shutdown → `SHUTTING_DOWN`.
- **Production methods (13)**: `health`, `guides.createDraft`,
  `guides.submit`, `guides.publish`, `guides.list`, `backups.create`,
  `backups.export`, `backups.list`, `backups.restore`, `backups.verify`,
  `backups.verifyLatest`, `backups.status`, `backups.scheduled`.
  `health` includes `appVersion`, `storageDir`, `dbPath`, `backupsDir`,
  `execPath`, `node`, `sqliteVersion`, `txActive` and is main-thread only.
- **Dev/CI-only methods** (not present in the staged production bundle):
  `test.commitHookFailure`, `test.holdTransaction`, `test.busyDb`,
  `test.execSql`, `test.integrityCheck`, `test.probeAuthorizer`,
  `test.pragmas`, `test.actorCall` (the test entry enables `configureFaults`
  for managed close-stage error injection; production actors reject it as
  `UNKNOWN_OP`). `scripts/stage-sidecar.mjs` copies only the
  production allowlist; `scripts/check-prod-bundle.mjs` fails CI if any test
  file, `test.*` method or test-service symbol appears in the staged bundle.
- **Key error codes**: previous D0a set plus `DB_LEASE_EXPIRED`,
  `DUPLICATE_REQUEST_ID`, `SIDECAR_PROTOCOL_ERROR` (`details.stage`,
  `details.bytes`, `details.limit`), `REQUEST_TOO_LARGE` (Rust pre-send),
  `BUNDLED_NODE_MISSING`, `SIDECAR_BUNDLE_MISSING`,
  `STORAGE_PATH_UNAVAILABLE` / `STORAGE_UNAVAILABLE`,
  `BACKUP_INVALID` / `BACKUP_VALIDATION_FAILED` / `RESTORE_VALIDATION_FAILED`
  / `RESTORE_FAILED` / `MIGRATION_BACKUP_FAILED`, `EXPORT_TARGET_UNAVAILABLE`,
  `UPDATE_INIT_FAILED` / `UPDATE_CHECK_FAILED` / `UPDATE_INSTALL_FAILED` /
  `PRE_UPDATE_BACKUP_FAILED` / `PRE_UPDATE_SHUTDOWN_FAILED`,
  `UNKNOWN_HEADLESS_COMMAND`. Trigger messages follow
  `constraint:<name>: <message>` and map to `CONSTRAINT_VIOLATION`
  (`details.constraint`, `deferred`, `pgCode:"23514"`).

### Headless CLI (used by CI and automation)

`StalcraftCompanion.exe --headless <command>`:

- `rpc <method> <params.json|->` — runs one production RPC through the
  bundled sidecar/storage and prints `{"ok":true,"result":...}` or
  `{"ok":false,"error":{...}}`;
- `update <manifest-url>` — checks the Tauri updater endpoint; if a newer
  version is offered: creates `backups.create {kind:"pre-update"}`, shuts the
  sidecar down with confirmation, reports `stage:"installing"`, verifies the
  signature and installs; tampered signatures fail with
  `UPDATE_INSTALL_FAILED`; lower/equal versions return `updated:false,
reason:"no_update_or_downgrade_rejected"`;
- `restart-probe` — starts the sidecar, kills it, measures ms to the next
  successful `health` after auto-restart;
- `version` — app version/storage/resource paths.

## Repository layout (D0b additions)

```
experiments/d0-desktop-poc/
├─ README.md / INSTALLER.md / RESULTS.md
├─ scripts/
│  ├─ fetch-node.mjs          official Node 26.15.0 zip + SHASUMS256 verification → resources/node/node.exe
│  ├─ node-runtime.json       pinned archive/node.exe SHA-256 metadata
│  ├─ stage-sidecar.mjs       copies production allowlist → resources/sidecar/
│  ├─ check-prod-bundle.mjs   CI guard: no test.* methods/files/symbols in the real staged bundle
│  ├─ set-version.mjs         bumps package.json/tauri.conf.json/Cargo.toml for N+1 builds
│  ├─ collect-bundle.mjs      finds NSIS *-setup.exe(+.sig) → StalcraftCompanion-setup.exe + installer-info.json
│  ├─ d0b-installer-e2e.mjs   install → bundled Node → clean-PATH launch → guide → restart → uninstall/reinstall → backup/restore
│  ├─ d0b-updater-e2e.mjs     local HTTP update server: bad signature → N→N+1 → data/backups kept → downgrade rejected
│  ├─ d0b-perf.mjs            cold start ×30, restart probe, load 100/500/32, heartbeat during backup/import → CSV/JSON
│  └─ lib/d0b.mjs             clean-PATH env, headless RPC runner, report helpers
├─ sidecar/src/
│  ├─ index.mjs               production entry (13 methods, no test code)
│  ├─ index.test.mjs          dev/CI entry (test.* handlers; never staged)
│  ├─ bootstrap.mjs           CLI args, storage/backup args, handlers, shutdown protocol, scheduler
│  ├─ test-service.mjs        test-only service/handlers (never staged)
│  ├─ backup-service.mjs      online backup/rotation/restore staging/verify drill/export/scheduler
│  ├─ db-client.mjs / db-actor.mjs / rpc-router.mjs / guides-service.mjs / migrations.mjs / ...
├─ sidecar/test/              15 files, 65 tests (D0a suite + D0b IPC/shutdown/backup-restore tests)
├─ src-tauri/
│  ├─ Cargo.toml / Cargo.lock / tauri.conf.json (bundle active, NSIS, resources, updater plugin)
│  ├─ src/lib.rs              storage/resource resolution, production manager, Tauri commands, headless CLI/updater, GUI window
│  ├─ src/sidecar.rs          production supervisor: bounded IPC parser, sanitized logs, shutdown confirmation, restart backoff
│  ├─ tests/sidecar_tests.rs  13 Rust tests (fake supervisor/protocol, fail-closed ack/updater control path + real production bundle integration)
│  └─ resources/              generated (gitignored): node/node.exe, sidecar/*.mjs
.github/workflows/d0b-windows-installer.yml   hosted windows-latest CI (17 check groups)
```

## Getting started (development / build)

Prerequisites: Node 26.15.0 (CI tooling only; the product uses bundled
`node.exe`), pnpm 12.29.0, Rust stable MSVC + Tauri Windows prerequisites
(MSVC build tools, WebView2 runtime), internet access for the official Node
download and Tauri NSIS tooling.

```powershell
cd experiments/d0-desktop-poc
pnpm install --frozen-lockfile
node scripts/fetch-node.mjs          # official Node 26.15.0 zip, SHA-256 verified, extracts resources/node/node.exe
node scripts/stage-sidecar.mjs       # production sidecar bundle → src-tauri/resources/sidecar
node scripts/check-prod-bundle.mjs   # guard: no test.* in the real staged bundle
node --test sidecar/test             # 65 tests
pnpm build                           # tsc --noEmit && vite build
# updater signing is mandatory for tauri build (createUpdaterArtifacts=true):
pnpm tauri build                     # full NSIS installer (bundle.active=true), produces *-setup.exe + .sig
node scripts/collect-bundle.mjs --version 0.1.0 --out-dir artifacts/installer-0.1.0
```

For an unsigned/test build use a local test key (never commit it):
`pnpm exec tauri signer generate -w <temp>\test.key --ci` then set
`TAURI_SIGNING_PRIVATE_KEY=<path>` and pass a `--config` override with the
matching `.pub` in `plugins.updater.pubkey` (see `INSTALLER.md` and the D0b
workflow). `INSTALLER.md` documents installation, WebView2 mode, update
manifest format, signing limitations and CI artifacts.

## Tests

- **Node**: `node --test sidecar/test` — **65 tests / 15 files**:
  D0a suite (guard 7, sqlite-invariants 10, authorizer 4, commit-hook 2, lease
  5, timeout-concurrency 9 (incl. maxQueuedBytes regressions), limits 4,
  heartbeat 1, crash-restart 1, logging 1, shutdown 2, config-failure 1) plus
  D0b `d0b-ipc-limits.test.mjs` (5), `d0b-shutdown.test.mjs` (6, including
  expired-drain fail-closed and injected ROLLBACK / WAL checkpoint / close
  errors with DB recovery + integrity check), `d0b-backup-restore.test.mjs`
  (7).
- **Rust**: `cargo test --locked` in `src-tauri/` — **13 tests**: fake sidecar
  roundtrip/shutdown confirmation/crash-restart/missing node, request size
  boundary, bounded stdout parser protocol violations + secret-free logs,
  shutdown budget/no-ack kill (`shutdown_failed`), sanitize allowlist, strict
  shutdown-ack schema validator (mandatory fields, wrong types, inconsistent
  rollback flags, checkpoint metadata), negative/incomplete/wrong-type ACK
  rejection via fake sidecar (**48 cases**: each checks `shutdown_confirmed=false`,
  `shutdown_rejected=true`, state `shutdown_failed`, raw ACK preserved, no
  success log, `sidecar_shutdown_rejected` present), accepting a valid ACK with
  successful rollback, updater control path failing closed with zero install
  closure calls, `PRE_UPDATE_SHUTDOWN_FAILED`, unchanged version and unconfirmed
  shutdown for **48 invalid ACKs + missing ACK (49 cases)**, positive updater
  control path with exactly one install call after a complete valid ACK, plus
  real production-bundle integration (real staged Node bundle asserts the full
  strict schema and `validate_shutdown_ack(...) == Ok(())`; bundled `node.exe`,
  storage layout, backups/restore, complete ACK/WAL truncation, sanitized logs,
  restart persistence).
- **CI**: D0b workflow runs all of the above plus real installer/updater/
  performance E2E on hosted `windows-latest`.

## Known limitations

- **Production update signing is BLOCKED / NOT VERIFIED**: the committed
  updater public key in `tauri.conf.json` has no matching private key in the
  repository or CI (`GitHub Secrets` production signing was not available).
  The N→N+1 update was verified with an **ephemeral CI test signing key**
  (`CI_TEST_SIGNING_PUBLIC_KEY`), which is not production signing. Authenticode
  code signing of the installer/exe is also not configured.
- **Clean Windows 11 VM: NOT VERIFIED** — all Windows results come from
  GitHub-hosted `windows-latest` (Windows Server 2025 image with preinstalled
  Node/Rust/Python/WebView2 tooling), not a clean Windows 11 VM.
- **WebView2 absence behaviour: NOT VERIFIED** — the installer embeds the
  WebView2 bootstrapper (`embedBootstrapper`; downloads the runtime only if
  missing); the hosted runner already has WebView2 runtime 158.x. An offline
  WebView2 installer would add ~127 MiB and exceed the 60 MiB target.
- **GUI coverage**: automated E2E drives the installed exe in headless mode
  (same binary, bundled Node, storage, backups, updater); a short normal
  windowed launch smoke is recorded on the hosted runner, but no automated UI
  click-through or clean-VM manual pass exists.
- **Timeout semantics**: `REQUEST_TIMEOUT` is only a response deadline; there
  is no real cancellation or idempotency key, so a timed-out write may still
  commit and blind client retries could duplicate work.
- **Deferred checks** live in the DB actor JS (SQLite has no deferred
  constraint triggers) and cover all service-mode paths; future internal-mode
  writers must call `runBeforeCommitChecks` (probe → content hash → snapshot
  refs). `content_hash` is an integrity digest, not a signature/MAC.
- **Test-only code**: `test-service.mjs`/`index.test.mjs` remain in the
  repository for CI tests but are excluded from the staged/installed bundle
  (guard + E2E verified). The `test_commit_probe`/`test_tx_ledger` tables and
  probe deferred check remain in the schema (no `test.*` RPC is exposed).
- **Backup retention** applies to files in `%LOCALAPPDATA%\StalcraftCompanion\backups`
  (daily 7 / weekly 4 / manual 10 / pre-* 5); external manual exports are not
  rotated automatically. RPO ≤24 h relies on the app being used daily
  (scheduler runs shortly after startup and hourly); RTO is restore from a
  validated local backup (seconds to minutes, ≤2 h target).
- **Hosted runner note**: `windows-latest` is not a clean Windows 11 VM;
  installer size/checksums depend on build inputs (Node binary pinned;
  timestamp/PE metadata may vary slightly per build).
- Root repository CI (`.github/workflows/ci.yml`) only runs for PRs to `main`;
  the D0b Draft PR targets the D0a spike branch, so the applicable CI is
  `.github/workflows/d0b-windows-installer.yml`.

## Rollback

Delete branch `spike/d0b-windows-installer` / close Draft PR (do not merge),
or remove `experiments/d0-desktop-poc/**` D0b additions and
`.github/workflows/d0b-windows-installer.yml`. No `main` file, product module,
migration or existing PR is modified.
