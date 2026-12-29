# D0a PoC — Results (audit follow-up)

Branch: `spike/d0a-tauri-sidecar-sqlite` (existing PR #51, Draft, unmerged).
Base: `main` `d3922f51d262af8c3a24c662dcdf9e5b4a0758a4`.
Starting HEAD of this follow-up: `b24913fb5cbbd833904b3e272a9e2d90e1ca160f`.
Scope: only `experiments/d0-desktop-poc/**` (the dedicated workflow
`.github/workflows/d0a-desktop-poc.yml` did not need changes in this follow-up).

The first audit-fix pass added lease tokens, timeout accounting and
SHA-256 verification. A later independent follow-up added the hard
`maxQueuedBytes` admission limit and two additional regression tests. Local
results below are from the initial 45-test pass at `96fe10b`; the final 47-test
suite and final code HEAD are verified separately below.

## Environment

| Item                  | Value                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| Authoring host        | Windows 11 (10.0.26300), x64                                                                            |
| Node                  | v26.15.0 (built-in `node:sqlite`, bundled SQLite 3.54.1)                                                |
| pnpm                  | 12.29.0 (root `packageManager`)                                                                         |
| Frontend build        | Vite 6.4.6, TypeScript, React 19, `@tauri-apps/api` 2.x (unchanged lockfile)                            |
| Rust (authoring host) | rustc/cargo 1.100.1, host target `x86_64-pc-windows-gnu`, **no C linker available** (no gcc/cl locally) |
| CI build/test host    | GitHub Actions `windows-latest` (MSVC Rust stable + Node 26.15.0)                                       |

## Local results (authoring host, initial audit-fix pass `96fe10b`)

### Sidecar tests — `node --test sidecar/test`

```
ℹ tests 45
ℹ suites 0
ℹ pass 45
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms ~3887
```

These local numbers are the first audit-fix pass only. The two hard
`maxQueuedBytes` regression tests were added afterward; they are included in
the final Windows CI result of 47/47 tests below.

| Test file                            | Tests  | Result               |
| ------------------------------------ | ------ | -------------------- |
| `guard.test.mjs`                     | 7      | PASS                 |
| `sqlite-invariants.test.mjs`         | 10     | PASS                 |
| `authorizer.test.mjs`                | 4      | PASS                 |
| `commit-hook.test.mjs`               | 2      | PASS                 |
| `lease.test.mjs`                     | 5      | PASS                 |
| `timeout-concurrency.test.mjs` (new) | 7      | PASS                 |
| `limits-backpressure.test.mjs`       | 4      | PASS                 |
| `heartbeat.test.mjs`                 | 1      | PASS                 |
| `crash-restart.test.mjs`             | 1      | PASS                 |
| `logging.test.mjs`                   | 1      | PASS                 |
| `shutdown.test.mjs`                  | 2      | PASS                 |
| `config-failure.test.mjs`            | 1      | PASS                 |
| **Total**                            | **45** | **45 pass / 0 fail** |

### Audit finding 1 — stale transaction handles (lease token)

| Check required by the brief                                 | Test(s)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Result |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Save `tx1`, finish transaction, reuse old handle            | `lease.test.mjs` "stale tx handle is closed…": `tx1.read()` / `tx1.write()` after commit → `DB_LEASE_EXPIRED` (`client_handle_closed`); also after rollback → closed, row rolled back                                                                                                                                                                                                                                                                                                                                              | PASS   |
| Create `tx2`, call `tx1.read()` / `tx1.write()` inside it   | Same test: inside `tx2` callback, `tx1.read`, `tx1.write` insert, `tx1.write` update → `DB_LEASE_EXPIRED`; `tx2` data stays `"original"`                                                                                                                                                                                                                                                                                                                                                                                           | PASS   |
| Old requests rejected                                       | Same test + raw protocol test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | PASS   |
| `tx2` data unchanged by stale handle                        | Same test: final rows `tx1-row=from-tx1`, `tx2-row=original`; no `tx1-injected`, no `tx1-late`                                                                                                                                                                                                                                                                                                                                                                                                                                     | PASS   |
| Stale token directly via DB actor protocol                  | "DB actor rejects stale and foreign lease tokens directly on its protocol": tokens from raw `txBegin`; after commit/rollback/no-lease → `DB_LEASE_EXPIRED` (`no_active_lease`); while lease B active → stale token A read/insert/update/commit/rollback all `DB_LEASE_EXPIRED` (`token_mismatch`); legacy `tx:true` without token → `DB_LEASE_EXPIRED` (`missing_lease_token`); bogus UUID → `token_mismatch`; standalone write during lease → `DB_LEASE_HELD`; nested `txBegin` → `NESTED_TRANSACTION_LEASE`; rows A and B intact | PASS   |
| `tx2` regular ops commit successfully                       | Same tests: `txCommit {leaseToken: B}` → `{committed:true}` exactly once; `tx2` commit works after stale attempts; normal `db.transaction` works afterwards                                                                                                                                                                                                                                                                                                                                                                        | PASS   |
| Rollback and FIFO with parallel RPC                         | "parallel RPC FIFO with a failing transaction and stale token rejection through test.actorCall": order `hold → submit-fail (NOT_FOUND, rollback) → draft-a → draft-b → list`; ledger committed once; only `fifo-a`/`fifo-b` persisted; health `txActive=false`; plus existing FIFO/pause/resume/shutdown tests                                                                                                                                                                                                                     | PASS   |
| Token invalidation on commit / rollback / failed commit     | `lease.test.mjs` raw protocol (commit & rollback) and `commit-hook.test.mjs` "commit-hook failure via raw actor protocol invalidates the lease token…" (failed COMMIT → `test_commit_probe_no_fail`, stale `execService`/`txCommit`/`txRollback` → `DB_LEASE_EXPIRED`, no probe/ledger rows, next `guides.createDraft` succeeds, `integrity_check` = `ok`)                                                                                                                                                                         | PASS   |
| FIFO, `AsyncLocalStorage`, nested-transaction ban preserved | Existing `lease.test.mjs` "DbClient lease: nested transaction and plain db.read/db.write inside callback are rejected" + RPC FIFO test still pass unchanged                                                                                                                                                                                                                                                                                                                                                                        | PASS   |

### Audit finding 2 — RPC timeout and actual concurrency

`REQUEST_TIMEOUT` is a response deadline only: the handler keeps running and
keeps its `inflight` slot, active id and `running` entry until its promise
really settles; late results are suppressed; there are no automatic retries and
no cancellation. New `timeout-concurrency.test.mjs` (7 tests):

| Check required by the brief                                                                              | Test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Result |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `maxInflight=1`, first handler never settles: second handler must not start after timeout                | "maxInflight=1: a timed-out handler keeps its slot…": after timeout + 80 ms `started.second === 0`, `queued=1`, `inflight=1`, `activeIds=1`, `running=1`, `timedOutPending=1`; only after resolving the first gate does second start and complete                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | PASS   |
| `maxInflight=2`, two long handlers: after timeout send 20 more; new ops must not start before old finish | "maxInflight=2: 20 requests after repeated timeouts never exceed real concurrency 2…": both timeout responses received, 20 requests queued, 150 ms later `startedQuick === 0`, `queued=20`, `inflight=2`, lines=2; settling `h1` starts only `q0` (`inflight=2`: `h2`+`q0`), `h2` still pending; all 20 quick handlers then start and complete strictly in FIFO order; observed `maxActive === 2`                                                                                                                                                                                                                                                                                                                                              | PASS   |
| Excess requests get `OVERLOADED`                                                                         | "queue overflow while slots are held by timed-out handlers…": `maxInflight=2`, `maxQueue=3`, 2 stuck timed-out handlers, 5 quick requests → q1..q3 queued, q4/q5 `OVERLOADED` immediately, `quickStarted=0`; after releasing s1 only q1..q3 run in order, `quickStarted=3` (overloaded never start later)                                                                                                                                                                                                                                                                                                                                                                                                                                      | PASS   |
| Late completion releases the slot exactly once                                                           | `maxInflight=1` test and `maxInflight=2` test: after late settlement stats `inflight/activeIds/running/timedOutPending/queued` all 0; "late completion releases the slot exactly once…" runs three sequential echo requests afterwards, each with `inflight=0` (no negative/double release)                                                                                                                                                                                                                                                                                                                                                                                                                                                    | PASS   |
| Delayed write after timeout is not re-executed automatically                                             | "late completion releases the slot exactly once and a timed-out delayed write is never retried automatically": handler invoked once, waits 180 ms past timeout → still `invocations=1`, `commit=0`, one response; resolving the write gate late → `commit=1`, `invocations=1`, still exactly one response (`REQUEST_TIMEOUT`), `cancelled:false`, slot released; three echo requests succeed afterwards                                                                                                                                                                                                                                                                                                                                        | PASS   |
| No double responses                                                                                      | All timeout tests assert exactly one response for timed-out ids (`responsesFor(id).length === 1`), total line counts exact (`lines.length === 22` / `7` / `4`), late settlements add no response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | PASS   |
| FIFO, queue, pause/resume and graceful shutdown re-checked                                               | Router unit pause/resume test + process-level queue overflow test (`limits-backpressure.test.mjs`) still pass; "graceful router drain waits for timed-out handlers to settle; stop() rejects queued work and ignores new input" (`drain()` stays pending until the timed-out handler resolves; input after `stop()` is not processed); `shutdown.test.mjs` idle + in-flight transaction drain still pass                                                                                                                                                                                                                                                                                                                                       | PASS   |
| Audit id reservation                                                                                     | "an active id stays reserved after timeout: duplicate ids are rejected…": duplicate while running and after timeout → `DUPLICATE_REQUEST_ID` (answered with `id:null`), original gets only its timeout response, id reusable only after real settlement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | PASS   |
| Process-level chain `timeout → late write → slot release → next transaction`                             | "process-level chain: timeout response → late write commits once → slot released → next transaction succeeds" (sidecar with `D0A_RPC_TIMEOUT_MS=400`, `test.holdTransaction {ms:650}`): `REQUEST_TIMEOUT` arrives before commit (`cancelled:false`, `timeoutMs:400`, `NOT cancelled`), health reports `txActive:true` while the handler is still running, a follow-up `guides.createDraft` waits behind the lease and then succeeds (`>= 100 ms`), ledger row `committed` exists exactly once, one stdout response for the timed-out call, stderr has `rpc_timeout_pending` then `rpc_late_settle` (`responseSent:false`, `action:"slot_released_without_retry"`), and no payload markers (`ledger-payload-marker`, slug, note) appear in logs | PASS   |

Updated existing `limits-backpressure.test.mjs` router unit test: timeout error
carries `details.cancelled === false` and a `NOT cancelled` message; immediately
after timeout the `never` handler still occupies `inflight=1`, `activeIds=1`,
`running=1`, `timedOutPending=1`; stats include `timedOutPending: 0` when idle.

### Audit finding 3 — `content_hash` verification

Shared algorithm `sidecar/src/content-hash.mjs`:
`"sha256:" + SHA-256(UTF-8 bytes of the exact content_snapshot string)` (64
lowercase hex). `guides-service.mjs` writes versions with
`computeContentHash(snapshot)`; the DB actor runs
`assertGuideContentHashes(db)` in `runBeforeCommitChecks` for **all**
`guide_versions` rows (drafts included) before COMMIT, with constraint name
`guide_version_content_hash_match`, `CONSTRAINT_VIOLATION`, `deferred: true`,
`pgCode: "23514"`, and `details.expected`/`details.actual` on mismatch.
Existing snapshot/pinned-items check (`guide_version_snapshot_items_match_trg`)
is preserved and still runs afterwards.

| Check required by the brief                             | Test                                                                                                                                                                                                                                                                                                                                                                                                           | Result |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Correct SHA-256 passes                                  | `sqlite-invariants.test.mjs` "content_hash deferred check: real SHA-256 passes…": direct draft insert with real digest commits; `guides.submit` → `in_review`; `guides.publish` → `published` with same hash; vertical slice also verifies stored `content_hash === computeContentHash(stored content_snapshot)`                                                                                               | PASS   |
| `sha256:x` rejected                                     | Same test: `sha256:x` (plus uppercase hex, missing prefix, empty, digest of another snapshot) → `CONSTRAINT_VIOLATION` / `guide_version_content_hash_match` / `deferred:true` / `pgCode:23514`; `sha256:x` triggers the `malformed content_hash` message; row not persisted                                                                                                                                    | PASS   |
| Hash from a different snapshot rejected                 | Same test (`wrongSnapshotHash = computeContentHash(JSON.stringify({items: []}))` for the real snapshot) → rejected with the same constraint; no row persisted                                                                                                                                                                                                                                                  | PASS   |
| Direct SQL cannot move a wrong hash into `in_review`    | "content_hash check blocks direct-SQL in_review/publish transactions…" Case A: raw actor transaction inserts guide + draft with `sha256:x` + matching pinned item + `UPDATE status='in_review'`; `txCommit` fails with `guide_version_content_hash_match` (`malformed content_hash`), whole transaction rolled back, token stale (`DB_LEASE_EXPIRED` on read/commit/rollback), no guide/version/item persisted | PASS   |
| Publishing a wrong-hash version fully rolls back        | Case B: pre-existing published v1; raw transaction inserts v2 draft (digest of a different snapshot), pinned item, `in_review`, `published` with metadata, and marks v1 `outdated`; `txCommit` fails with `guide_version_content_hash_match`; v2 and its item are absent, v1 is still `published` with original `published_at`/`published_by`, `guides.list` reports v1 published, `versionCount === 1`        | PASS   |
| After a failed commit the next correct operation passes | Case B continues: stale token rejected (`DB_LEASE_EXPIRED`), `guides.createDraft` v2 (real digest) → `submit` → `publish` succeeds, v1 becomes `outdated`, v2 published with `content_hash === computeContentHash(stored snapshot)`                                                                                                                                                                            | PASS   |
| `PRAGMA integrity_check` returns `ok`                   | Both content-hash tests: `test.integrityCheck` → `{ok:true,result:["ok"]}` after failed raw commits and after the successful v2 publish                                                                                                                                                                                                                                                                        | PASS   |
| Existing SQL fixtures corrected                         | `sqlite-invariants.test.mjs`: the direct valid draft insert in "guide_versions insert guard…" now uses a real digest; the snapshot-mismatch test (count/ref/note) now inserts real digests (`computeContentHash(snapshot)`) so it still fails on `guide_version_snapshot_items_match_trg`, not on the hash check; negative hash cases use intentionally bad values                                             | PASS   |

### Existing D0a guarantees (regression pass)

All original safety tests still pass without weakening: guard/tokenizer (7),
SQLite authorizer and PRAGMA/ATTACH/DETACH/DDL/tx-control/`load_extension`
denials (4), multi-statement and `OR REPLACE` bans (`recursive_triggers=ON` +
`trusted_schema=OFF` + builtin-only triggers, sqlite-invariants 10), single
SQLite connection in the DB actor, FIFO lease + `BEGIN IMMEDIATE`, deferred
checks in the open transaction before COMMIT, payload-free logs (1), JSONL RPC
limits/queue/backpressure/oversize (4), crash-kill SIGKILL recovery +
`integrity_check` (1), config failures (1), heartbeat during busy actor (1),
graceful shutdown (2).

### Frontend build (local)

`pnpm build` (`tsc --noEmit && vite build`) → exit 0: Vite 6.4.6, 32 modules
transformed, `dist/index.html` 0.41 kB, `dist/assets/index-*.css` 4.91 kB,
`dist/assets/index-*.js` 233.48 kB, built in ~1.07 s. No frontend source files
changed in this follow-up.

### Rust / Cargo

Rust sources, `Cargo.toml`, `Cargo.lock` and `.github/workflows/d0a-desktop-poc.yml`
are unchanged by this follow-up. As before, the authoring host cannot compile
Rust (no C linker for `x86_64-pc-windows-gnu`); `windows-latest` CI is the
authoritative environment for `cargo test --locked` (4 tests) and
`pnpm tauri build --no-bundle`.

## Initial CI results (`windows-latest`) — first audit-fix pass

**Initial audit-fix code commit:** `96fe10b0e1f66370209e05d0b452fea397a5c0d1`.
These runs verified the three primary findings (lease tokens, timeout
accounting, and content hashes). A later independent review found that
`maxQueuedBytes` was declared but not enforced; the correction and final
verification are recorded in the next section.

### D0a Desktop PoC workflow

- **Run #6** — `pull_request`, PR #51, run ID `52562430853`, head `96fe10b` —
  **completed / success**:

  | Job                                                           | Steps passed | Result  |
  | ------------------------------------------------------------- | ------------ | ------- |
  | Sidecar tests + frontend build (Node 26.15.0, windows-latest) | 15/15        | success |
  | Tauri Rust tests + Windows build (windows-latest)             | 19/19        | success |

- **Run #5** — `push` to `spike/d0a-tauri-sidecar-sqlite`, run ID `52562421887`,
  same head `96fe10b` — **completed / success** (both jobs: 15/15 and 19/19
  steps).
- Artifacts (present, not expired at the time of verification):
  - `d0a-sidecar-logs` — artifact id `18161827125`, 3,764 bytes.
  - `d0a-desktop-windows` — artifact id `18162031947`, 2,784,915 bytes
    (includes `stalcraft-d0a-poc.exe`).

Evidence from the uploaded logs of run #6:

- `d0a-sidecar-logs/versions.txt`: `v26.15.0`, `12.29.0`,
  `Microsoft Windows NT 10.0.26100.0`.
- `d0a-sidecar-logs/sidecar-tests.log`: `tests 45`, `pass 45`, `fail 0`,
  `cancelled 0`, `skipped 0`, `duration_ms 5204.3289` (includes the new
  `lease`, `timeout-concurrency` and `content_hash` regressions).
- `d0a-sidecar-logs/frontend-build.log`: `tsc --noEmit && vite build` exit 0 —
  Vite 6.4.6, `dist/index.html` 0.43 kB, css 4.91 kB, js 233.48 kB, built in
  583 ms.
- `d0a-desktop-windows/.../d0a-desktop-logs/versions.txt`: `v26.15.0`,
  `12.29.0`, `rustc 1.101.0 (4fe83d837 2026-12-22)`,
  `cargo 1.101.0 (6b5fa4792 2026-12-16)`.
- `rust-tests.log`: `cargo test --locked` → `tests/sidecar_tests.rs`:
  `running 4 tests` … `test result: ok. 4 passed; 0 failed; 0 ignored; 0
measured; 0 filtered out; finished in 0.45s` — all four `ok`
  (`fake_sidecar_rpc_roundtrip_and_error_shapes`,
  `fake_sidecar_missing_entry_and_missing_node_fail_cleanly`,
  `real_sidecar_roundtrip_health_and_guides`,
  `fake_sidecar_crash_fails_pending_and_restarts_with_backoff`); test profile
  compiled/finished in 30.47 s.
- `tauri-build.log`: `pnpm tauri build --no-bundle` → `Finished release profile
[optimized] target(s) in 58.97s`; `Built application at:
…\experiments\d0-desktop-poc\src-tauri\target\release\stalcraft-d0a-poc.exe`.
- `build-artifacts.txt` (inventory step): lists `stalcraft-d0a-poc.exe`,
  `Length : 8849408`; the artifact zip contains
  `stalcraft-d0a-poc.exe` (8,849,408 bytes).

### Repository CI workflow (`CI`)

- **Run #431** — `pull_request`, PR #51, run ID `52562430900`, head `96fe10b` —
  **completed / success**, all 11 jobs **success**: Unit tests (no database),
  Migrations check (PostgreSQL 18), Typecheck and build, Integration tests
  (PostgreSQL 18), Data-quality checks (PostgreSQL 18), Commitlint (PR
  commits), Prettier format check, Docker Compose smoke test, ESLint, E2E
  tests (Playwright + PostgreSQL 18), Performance smoke (PostgreSQL 18).

### PR #51 state after the initial audit-fix pass

At that stage PR #51 was Open, Draft and unmerged. The final state after the
independent queued-byte follow-up is recorded below.

## Final verification — hard queued-byte limit included

**Final code HEAD:** `3dba2b0231319e7b7e57112cbe900cdd3e26353a`
on `spike/d0a-tauri-sidecar-sqlite`, based on `main`
`d3922f51d262af8c3a24c662dcdf9e5b4a0758a4`.

### Audit finding 4 — hard `maxQueuedBytes` enforcement

The independent review found that `maxQueuedBytes` was defined and
`queuedBytes` was tracked, but the router did not reject a request that would
exceed the configured byte budget.

The correction in `sidecar/src/rpc-router.mjs` now:

- computes request size using UTF-8 byte length;
- enforces the cumulative hard byte budget before reserving the request ID or
  adding a waiting request to the FIFO queue;
- rejects over-budget waiting requests with `OVERLOADED` and
  `details.reason = "max_queued_bytes"`;
- leaves immediate-start requests outside the waiting-queue budget;
- preserves the independent `maxQueue` item limit and pause/resume thresholds.

Two regression tests were added to `timeout-concurrency.test.mjs`:

1. A queued request that individually fits but would exceed the remaining
   cumulative byte budget is rejected; the rejected ID is reusable after
   capacity is freed. An immediate-start request larger than the queue budget
   is allowed because it never enters the waiting queue.
2. Five UTF-8 JSONL frames sent in one input burst cannot grow the queued bytes
   beyond the configured limit; excess requests receive `OVERLOADED`.

The file now contains 9 tests in `timeout-concurrency.test.mjs` (7 prior tests
plus 2 queue-budget tests).

### Final D0a Windows workflow

- **Run #34** — `pull_request`, PR #51, run ID `52567385957`, final code
  HEAD `3dba2b0` — **completed / success**.
- **Run #33** — `push` to `spike/d0a-tauri-sidecar-sqlite`, run ID
  `52567378207`, same HEAD — **completed / success**.
- Both jobs in each run succeeded:
  - Sidecar tests + frontend build (Node 26.15.0, `windows-latest`) —
    15/15 steps.
  - Tauri Rust tests + Windows build (`windows-latest`) — 19/19 steps.

Evidence downloaded from the final PR run #34:

- `versions.txt`: Node `v26.15.0`, pnpm `12.29.0`, Windows Server
  `10.0.26100.0`.
- `sidecar-tests.log`: **47 tests, 47 pass, 0 fail**, duration
  `5826.4427 ms`.
- `rust-tests.log`: 4 tests, 4 passed, 0 failed, including the real sidecar
  health/guides roundtrip.
- `tauri-build.log`: `pnpm tauri build --no-bundle` completed successfully.
- `build-artifacts.txt` and the downloaded artifact both contain
  `stalcraft-d0a-poc.exe`, **8,849,408 bytes**.

Final D0a artifacts (present and not expired at verification):

- `d0a-sidecar-logs` — artifact id `18164232913`, 3,850 bytes.
- `d0a-desktop-windows` — artifact id `18163623265`, 2,784,918 bytes.

### Final repository CI

**Run #444** — `pull_request`, PR #51, run ID `52567385893`, code HEAD
`3dba2b0` — **completed / success, 11/11 jobs**:

- Unit tests (no database)
- Migrations check (PostgreSQL 18)
- Typecheck and build
- Integration tests (PostgreSQL 18)
- Data-quality checks (PostgreSQL 18)
- Commitlint (PR commits)
- Prettier format check
- Docker Compose smoke test
- ESLint
- E2E tests (Playwright + PostgreSQL 18)
- Performance smoke (PostgreSQL 18)

### PR #51 after the independent follow-up

PR #51 remains **Open / Draft / Unmerged**. No force push or merge was
performed. The branch contains 24 commits and 52 changed files; all changed
paths remain within `experiments/d0-desktop-poc/**` and the dedicated
`.github/workflows/d0a-desktop-poc.yml`. The `main` SHA is unchanged.
ADR-0035 remains `proposed`; Gate B has not been granted.

## Final documentation-only verification — final PR HEAD

**Final PR HEAD:** `71dd9d58f7fd86ff60eff65d396003c27b5d1f55`. This final
commit only refreshes the PR inventory in this document; the D0a implementation
is unchanged from the code HEAD `3dba2b0231319e7b7e57112cbe900cdd3e26353a`.

- **D0a Desktop PoC #45** — PR run ID `52569488607`, final PR HEAD
  `71dd9d5` — completed / success. Sidecar/frontend job: 15/15 steps;
  Rust/Tauri Windows job: 19/19 steps.
- **D0a Desktop PoC #44** — push run ID `52569478369`, same final HEAD —
  completed / success.
- **Repository CI #450** — run ID `52569488587`, same final HEAD —
  completed / success, all 11/11 jobs, including Prettier format check,
  Integration tests and Docker Compose smoke test.
- Artifacts from PR run #45 (present and not expired at verification):
  - `d0a-sidecar-logs` — artifact id `18165447439`, 3,854 bytes.
  - `d0a-desktop-windows` — artifact id `18164622292`, 2,784,916 bytes.

Downloaded final-head artifacts independently confirm:

- Node `v26.15.0`, pnpm `12.29.0`, Windows Server `10.0.26100.0`.
- Sidecar tests: **47/47 pass**, 0 failures.
- Rust tests: **4/4 pass**, including the real sidecar roundtrip.
- `pnpm tauri build --no-bundle`: success.
- `stalcraft-d0a-poc.exe`: **8,849,408 bytes**, present in the Windows artifact.

PR #51 at this final HEAD remains Open / Draft / Unmerged, with 24 commits and
52 changed files. Base `main` remains `d3922f51d262af8c3a24c662dcdf9e5b4a0758a4`.
No application modules were moved, no merge was performed, ADR-0035 remains
`proposed`, and Gate B has not been granted.

## Residual notes and limitations

- **Timeout is not cancellation**: a timed-out handler keeps its slot and may
  still commit its writes after the caller received `REQUEST_TIMEOUT`; there
  are no automatic retries and no idempotency keys, so callers must not blindly
  retry non-idempotent operations.
- **Deferred checks are DB-actor JS checks** (SQLite lacks deferred constraint
  triggers): they cover every service-mode path, but future internal-mode
  writers must call `runBeforeCommitChecks` (probe → content hash → snapshot
  refs).
- **`content_hash` is an integrity digest of the exact stored snapshot UTF-8
  string**, not a signature/MAC, and does not canonicalize JSON. It is checked
  for every version including drafts; databases containing legacy malformed
  hashes would reject commits until fixed (the PoC DB is per-user temp).
- **Lease tokens are actor-generated random UUIDs** validated inside the DB
  actor; they are in-process capabilities on trusted local stdio, not user
  authentication.
- **Test-only RPCs** (`test.actorCall`, `test.execSql`, `test.probeAuthorizer`,
  `test.holdTransaction`, `test.busyDb`, etc.) remain compiled in for the PoC
  and must be removed/gated before any product build.
- **Shared resources**: the D0a workflow and repository CI must both be green on
  the final SHA; the follow-up RESULTS update is a docs-only commit and its
  runs are recorded in the PR checks and the final report.
