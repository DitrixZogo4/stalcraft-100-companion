# D0a PoC — Results

Branch: `spike/d0a-tauri-sidecar-sqlite` (cut from `main` `d3922f5`).
Scope: only `experiments/d0-desktop-poc/` and `.github/workflows/d0a-desktop-poc.yml`.

## Environment

| Item                  | Value                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| Authoring host        | Windows 11 (10.0.26300), x64                                                                                    |
| Node                  | v26.15.0 (built-in `node:sqlite`, bundled SQLite 3.54.1)                                                        |
| pnpm                  | 12.29.0 (root `packageManager`)                                                                                 |
| Frontend build        | Vite 6.4.6, TypeScript, React 19, `@tauri-apps/api` 2.x (resolved via `pnpm-lock.yaml`)                         |
| Rust (authoring host) | rustc/cargo 1.100.1, host target `x86_64-pc-windows-gnu`, **no linker available** (no gcc/cl available locally) |
| CI build/test host    | GitHub Actions `windows-latest` (MSVC Rust stable + Node 26.15.0)                                               |

## Local results (authoring host)

### Sidecar tests — `node --test sidecar/test`

Command: `node --test sidecar/test` in `experiments/d0-desktop-poc` (Node v26.15.0).

```
ℹ tests 32
ℹ suites 0
ℹ pass 32
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms ~4400
```

| Test file                      | Tests  | Result               |
| ------------------------------ | ------ | -------------------- |
| `guard.test.mjs`               | 7      | PASS                 |
| `sqlite-invariants.test.mjs`   | 8      | PASS                 |
| `authorizer.test.mjs`          | 4      | PASS                 |
| `commit-hook.test.mjs`         | 1      | PASS                 |
| `lease.test.mjs`               | 2      | PASS                 |
| `heartbeat.test.mjs`           | 1      | PASS                 |
| `crash-restart.test.mjs`       | 1      | PASS                 |
| `limits-backpressure.test.mjs` | 4      | PASS                 |
| `logging.test.mjs`             | 1      | PASS                 |
| `shutdown.test.mjs`            | 2      | PASS                 |
| `config-failure.test.mjs`      | 1      | PASS                 |
| **Total**                      | **32** | **32 pass / 0 fail** |

### 16 bypass scenarios mapping (all PASS locally)

| #   | Scenario                                                                                                                                                                                                                                                     | Verified by                                                                                   | Result |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ------ |
| 1   | JS SQL guard rejects dangerous/multi-statement SQL, comments/mixed case/literals handled                                                                                                                                                                     | `guard.test.mjs` (7 tests)                                                                    | PASS   |
| 2   | CHECK / UNIQUE / FK / append-only schema constraints via direct SQL                                                                                                                                                                                          | `sqlite-invariants.test.mjs`                                                                  | PASS   |
| 3   | `trusted_schema=OFF` keeps builtin-only triggers working; schema-embedded UDF rejected (`unsafe use of casefold()`); top-level UDF works                                                                                                                     | `authorizer.test.mjs` (trusted_schema test + probe `SELECT casefold('КЛЮЧ')`), vertical slice | PASS   |
| 4   | `INSERT/UPDATE OR REPLACE` blocked by guard; raw `INSERT OR REPLACE` blocked by `recursive_triggers=ON` append-only trigger; row unchanged                                                                                                                   | `sqlite-invariants.test.mjs` append-only test                                                 | PASS   |
| 5   | Logs contain no payload data: stderr JSONL records lack title/note/token/SQL text; stdout is ready + responses only                                                                                                                                          | `logging.test.mjs`                                                                            | PASS   |
| 6   | SIGKILL during open transaction: restart recovers, uncommitted ledger row rolled back, committed guide intact                                                                                                                                                | `crash-restart.test.mjs`                                                                      | PASS   |
| 7   | Nested `transaction()` → `NESTED_TRANSACTION_LEASE`; plain `db.read/write` in callback → `DB_LEASE_VIOLATION`; queued RPCs wait and finish in FIFO order after COMMIT                                                                                        | `lease.test.mjs`                                                                              | PASS   |
| 8   | Bounded queue: 420 requests during a held tx → excess `OVERLOADED`, accepted ones succeed, tx commits once; router unit test pauses/resumes stdin at byte thresholds                                                                                         | `limits-backpressure.test.mjs`                                                                | PASS   |
| 9   | 4 MiB + 512 B request → `REQUEST_TOO_LARGE` (id null), sidecar stays healthy, stdout valid JSONL; malformed frames → structured errors                                                                                                                       | `limits-backpressure.test.mjs`                                                                | PASS   |
| 10  | Guard rejects PRAGMA/ATTACH/DROP/BEGIN; authorizer (guard bypassed via `test.probeAuthorizer`) denies PRAGMA/ATTACH/DETACH/DDL/VACUUM/REINDEX/ANALYZE/txn-control with `SQL_FORBIDDEN` (errcode 23); `load_extension` rejected; pragmas and schema unchanged | `authorizer.test.mjs` (3 sidecar tests)                                                       | PASS   |
| 11  | After crash restart and after graceful shutdown: `PRAGMA integrity_check` → `["ok"]`                                                                                                                                                                         | `crash-restart.test.mjs`, `shutdown.test.mjs`                                                 | PASS   |
| 12  | `test.commitHookFailure`: `CONSTRAINT_VIOLATION` details `{constraint:"test_commit_probe_no_fail", deferred:true, pgCode:"23514"}`, all inserts rolled back, DB usable afterwards                                                                            | `commit-hook.test.mjs`, vertical slice, Rust real-sidecar test                                | PASS   |
| 13  | Direct-SQL snapshot/pinned mismatch (count, sourceRevisionId, note text) fails at COMMIT with `guide_version_snapshot_items_match_trg`, status stays `draft`; matching rows pass                                                                             | `sqlite-invariants.test.mjs`                                                                  | PASS   |
| 14  | `test.busyDb {ms:1500}`: 4 health calls each < 400 ms while actor worker busy; DB-bound `guides.list` waits ≥ 300 ms and completes after                                                                                                                     | `heartbeat.test.mjs`                                                                          | PASS   |
| 15  | Graceful shutdown: idle → exit 0; in-flight 450 ms tx drained before exit, response received, ledger row committed on disk, exit 0, logs `shutdown_begin`/`shutdown_complete`                                                                                | `shutdown.test.mjs`                                                                           | PASS   |
| 16  | Directory-as-DB, corrupt DB file (bytes unchanged), parent-is-file: exit code 1, empty stdout, JSONL stderr with `startup_failed`, no ready line; fresh DB path afterwards migrates and serves normally                                                      | `config-failure.test.mjs`                                                                     | PASS   |

### Frontend build (local)

`pnpm install --frozen-lockfile` → exit 0 (lockfile accepted, `esbuild` build
approved via `allowBuilds` in `pnpm-workspace.yaml`).
`pnpm build` (`tsc --noEmit && vite build`) → exit 0:

```
dist/index.html                0.41 kB │ gzip: 0.29 kB
dist/assets/index-*.css        4.91 kB │ gzip: 1.64 kB
dist/assets/index-*.js       233.41 kB │ gzip: 72.86 kB
✓ built in ~2s
```

### Cargo.lock

`cargo generate-lockfile` succeeded locally (resolved 383 packages; committed
`src-tauri/Cargo.lock`). Compiling/linking was **not** possible locally because
the authoring host has no C linker (`gcc`/`cl` absent); Rust compilation and
tests are executed on CI (`windows-latest`, MSVC).

## CI results (`windows-latest`)

Workflow: `.github/workflows/d0a-desktop-poc.yml` (`D0a Desktop PoC`).

### Run `D0a Desktop PoC` #2 — pull_request, PR #51, run ID `52553271343`, head `cb5114d` — **success**

| Job                                                           | Steps passed | Result  |
| ------------------------------------------------------------- | ------------ | ------- |
| Sidecar tests + frontend build (Node 26.15.0, windows-latest) | 15/15        | success |
| Tauri Rust tests + Windows build (windows-latest)             | 19/19        | success |

Evidence from the uploaded artifacts (downloaded 2026-12-29):

- **`d0a-sidecar-logs`** (artifact id `18156484360`, 3,203 bytes):
  - `versions.txt`: `v26.15.0`, `12.29.0`, `Microsoft Windows NT 10.0.26100.0`.
  - `sidecar-tests.log`: `node --test --test-reporter=spec "sidecar/test"` →
    `tests 32`, `pass 32`, `fail 0`, `cancelled 0`, `skipped 0`,
    `duration_ms 4639.0859`.
  - `frontend-build.log`: `tsc --noEmit && vite build` exit 0 — Vite 6.4.6,
    32 modules transformed, `dist/index.html` 0.43 kB, `dist/assets/index-*.css`
    4.91 kB, `dist/assets/index-*.js` 233.48 kB, built in 669 ms.
  - `frontend-dist.txt`: `index.html` 426 B, css 4,912 B, js 233,483 B.
- **`d0a-desktop-windows`** (artifact id `18159720178`, 2,789,970 bytes):
  - `versions.txt`: `v26.15.0`, `12.29.0`, `rustc 1.101.0 (4fe83d837 2026-12-22)`,
    `cargo 1.101.0 (6b5fa4792 2026-12-16)`.
  - `rust-tests.log`: `cargo test --locked` → `tests/sidecar_tests.rs`:
    `running 4 tests` … `test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.60s`
    (test profile compile 2m 44s). Tests: `fake_sidecar_rpc_roundtrip_and_error_shapes`,
    `fake_sidecar_missing_entry_and_missing_node_fail_cleanly`,
    `fake_sidecar_crash_fails_pending_and_restarts_with_backoff`,
    `real_sidecar_roundtrip_health_and_guides` — all `ok` (the real sidecar
    test ran against `node` v26.15.0 on the runner, not skipped).
  - `tauri-build.log`: `pnpm tauri build --no-bundle` →
    `Finished release profile [optimized] target(s) in 3m 42s`;
    `Built application at: …\experiments\d0-desktop-poc\src-tauri\target\release\stalcraft-d0a-poc.exe`.
  - Built exe included in the artifact: `stalcraft-d0a-poc.exe`, 8,849,408 bytes.
- **Push run** `D0a Desktop PoC` #1 — run ID `52553123982`, same head `cb5114d`,
  event `push` — also **success** (both jobs: 15/15 and 19/19 steps).
- **Repository `CI` run #429** — run ID `52553271352`, head `cb5114d`, PR #51 —
  **success**, all 11 jobs: Unit tests (no database), Migrations check
  (PostgreSQL 18), Typecheck and build, Integration tests (PostgreSQL 18),
  Data-quality checks (PostgreSQL 18), Commitlint (PR commits), Prettier format
  check, Docker Compose smoke test, ESLint, E2E tests (Playwright + PostgreSQL 18),
  Performance smoke (PostgreSQL 18).

Follow-up note: in run #2 the informational "Build artifacts" step printed
`expected exe not found` because its relative path was checked from the
experiment directory (the job-level `working-directory`), while the exe itself
was built and uploaded correctly (confirmed inside `d0a-desktop-windows`). The
follow-up commit fixes that inventory path to
`src-tauri/target/release/stalcraft-d0a-poc.exe` and records these results; the
workflow run for that commit re-verifies the inventory step (`build-artifacts.txt`
in `d0a-desktop-windows` then lists the exe size).

## Notes and residual risks

- **Migration v1 only**; the PoC intentionally implements just the guides slice
  and one static migration.
- **Deferred checks are a DB-actor responsibility**: they cover all
  service-mode paths, but SQLite has no native deferred constraint triggers, so
  any future internal-mode writer must invoke `runBeforeCommitChecks`.
- **UDF scope**: `casefold()` is top-level only by design (`trusted_schema=OFF`);
  a CHECK constraint referencing it fails at DDL/DML time, which is verified.
- **`OR REPLACE`** is blocked twice (guard + `recursive_triggers=ON` trigger);
  the engine-level test intentionally bypasses the guard.
- **Node runtime discovery**: the Rust shell resolves `node` from `PATH`
  (`D0A_NODE_BIN` override); bundling a Node runtime or producing a standalone
  sidecar binary, code signing, and installers are later milestones.
- **Root CI**: the Draft PR to `main` also triggers the repository's 11-job
  `CI` workflow because the experiment lives in the same repo. Those jobs do
  not depend on the experiment; the experiment's own workflow is the one that
  validates the PoC.
