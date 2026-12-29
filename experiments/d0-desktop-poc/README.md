# Stalcraft Desktop — D0a PoC (isolated experiment)

Vertical-slice proof for the desktop architecture proposed in
`docs/DECISIONS.md` (ADR-0035) and `docs/DESKTOP_MIGRATION_PLAN.md`: a
**Tauri 2 shell**, a **Node 26.15.0 sidecar** speaking **JSONL over stdio**, and
a **`node:sqlite` single-writer DB actor** inside a worker thread.

> **Status:** isolated experiment (`spike/d0a-tauri-sidecar-sqlite`, based on
> `main` `d3922f5`). No product module was migrated and no existing file outside
> `experiments/d0-desktop-poc/` and `.github/workflows/d0a-desktop-poc.yml`
> was changed. Not production-ready — see [Known limitations](#known-limitations).

## What is implemented

- **Guides vertical slice** — `guides.createDraft`, `guides.submit`,
  `guides.publish`, `guides.list` with real SQLite tables, triggers,
  constraints, versioning (`published` → `outdated` on a new publish) and
  Cyrillic-aware search through the top-level `casefold()` UDF.
- **Layered invariant enforcement** — JS SQL guard, SQLite authorizer,
  builtin-only triggers/CHECK/FK/UNIQUE constraints, and commit-time deferred
  checks (PostgreSQL `DEFERRABLE` constraint-trigger equivalent):
  `guide_version_content_hash_match` (SHA-256 of the exact stored snapshot,
  every version including drafts), `guide_version_snapshot_items_match_trg`
  (snapshot items mirror pinned rows) and the test-only
  `test_commit_probe_no_fail`.
- **Single-writer DB actor** in a `worker_threads` worker; main thread keeps a
  FIFO transaction-lease gate plus `AsyncLocalStorage` lease context, and the
  actor issues/validates its own per-transaction **lease token** (stale or
  foreign handles get `DB_LEASE_EXPIRED` inside the actor, not only in the JS
  client).
- **JSONL RPC router** with 4 MiB request/response limits, bounded queue and
  in-flight count, stdin pause/resume backpressure, per-request response
  deadline (`REQUEST_TIMEOUT` is not cancellation: timed-out handlers keep
  their slot and active id until they really settle, late results are
  suppressed), structured errors, stderr-only JSONL logging (no payload data).
- **Tauri 2 Rust supervisor** — direct `std::process::Command` spawn (no shell
  plugin), ready handshake, response routing by id, restart with capped
  exponential backoff, graceful stdin-close shutdown on app exit.
- **React + Vite + TypeScript UI** with only two Tauri commands: `rpc` and
  `sidecar_status`.
- **45 Node tests** (`node:test`, zero test dependencies) covering the 16
  bypass scenarios from the D0a brief plus dedicated audit regressions for
  stale lease tokens, timeout accounting (router unit + real sidecar process
  chain) and content_hash verification, plus **4 Rust tests** and a Windows CI
  workflow that builds the Tauri executable, runs all tests, and uploads
  logs/artifacts.

## Architecture

```
React/Vite SPA
  ├─ invoke("rpc", { method, params }) ──► #[tauri::command] rpc (spawn_blocking)
  │                                            └─ SidecarManager::rpc  (Rust supervisor)
  │                                                  │ JSONL stdin/stdout (UTF-8, one JSON object per line)
  └─ invoke("sidecar_status") ───────────► SidecarManager::status      │
                                                                       ▼
                                        Node 26.15.0 sidecar main thread (sidecar/src/index.mjs)
                                          ├─ RpcRouter: limits, FIFO/bounded queue, backpressure, timeout, JSONL logs (stderr)
                                          ├─ GuidesService: validation + transactions over DbClient
                                          └─ DbClient: FIFO lease gate + AsyncLocalStorage lease enforcement
                                                │ worker_threads postMessage (op, sql, params)
                                                ▼
                                        DB actor worker (db-actor.mjs) — only code touching node:sqlite
                                          ├─ service mode: JS guard + SQLite authorizer + DML
                                          ├─ transaction control / migrations / deferred checks (internal mode)
                                          └─ before COMMIT: runBeforeCommitChecks(db)
                                                │
                                                ▼
                                        SQLite file in WAL mode (node:sqlite, built-in, no native addons)
```

### Invariant layers (defense in depth)

| Layer                                           | Where                                                       | What it stops                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. JS SQL guard                                 | `sidecar/src/sql-guard.mjs` (also re-run in the actor)      | Multi-statement SQL (including comments hiding `;`), `PRAGMA`, `ATTACH`/`DETACH`, `VACUUM`, `REINDEX`, `ANALYZE`, `EXPLAIN`, transaction control, DDL, `REPLACE`, `INSERT/UPDATE OR REPLACE`, empty/malformed statements. Single statement only: `SELECT`/`VALUES`/`WITH` (read) or `INSERT`/`UPDATE`/`DELETE` (write).                                                                                                                                                                                                                                                                                                                                               |
| 2. SQLite authorizer                            | `db-actor.mjs` `authorizer()`                               | Even with the JS guard bypassed: only SELECT/READ/FUNCTION/INSERT/UPDATE/DELETE are allowed in service mode. Everything else (PRAGMA, ATTACH, DETACH, BEGIN/COMMIT/ROLLBACK/SAVEPOINT, CREATE/DROP/ALTER, VACUUM, REINDEX, ANALYZE, `load_extension`) is denied by SQLite with `SQL_FORBIDDEN` (`authorization denied`, errcode 23).                                                                                                                                                                                                                                                                                                                                  |
| 3. Schema constraints and builtin-only triggers | `sidecar/src/migrations.mjs`                                | Append-only `source_revisions`, `guide_version_items`, no-delete/immutability and status machine for `guide_versions`, CHECK/FK/UNIQUE constraints. Triggers use only builtins (`RAISE`, `json_valid`, `json_extract`) so they keep working with `trusted_schema=OFF`.                                                                                                                                                                                                                                                                                                                                                                                                |
| 4. Deferred commit checks                       | `sidecar/src/deferred-checks.mjs` in DB actor before COMMIT | PostgreSQL `DEFERRABLE INITIALLY DEFERRED` constraint-trigger equivalents, run inside the still-open transaction right before COMMIT in this order: `test_commit_probe_no_fail` (test-only), `guide_version_content_hash_match` (`content_hash` must equal `<code>sha256:</code>` + 64 lowercase hex of `SHA-256(content_snapshot UTF-8)` for **every** `guide_versions` row, drafts included), `guide_version_snapshot_items_match_trg` (snapshot items must mirror pinned rows exactly). On failure the actor rolls back the whole transaction and returns `CONSTRAINT_VIOLATION` with `details.constraint`, `details.deferred = true`, `details.pgCode = "23514"`. |

Why `recursive_triggers=ON`: with the default `OFF`, `INSERT OR REPLACE` and
`UPDATE OR REPLACE` resolve conflicts by deleting the row **without firing
BEFORE DELETE triggers**, silently bypassing append-only triggers. The PoC
enables `recursive_triggers` and additionally rejects `OR REPLACE` in the
guard; a bypass test proves the engine-level trigger fires even when the guard
is skipped.

### Connection baseline (asserted during actor startup)

`journal_mode=WAL`, `foreign_keys=ON`, `recursive_triggers=ON`,
`busy_timeout=5000`, `synchronous=FULL`, `trusted_schema=OFF`, plus
`new Database(path, { enableForeignKeyConstraints: true, timeout: 5000, defensive: true, allowExtension: false })`.
The ready handshake and `test.pragmas` expose the effective values; the actor
refuses to become ready if a baseline pragma does not match.

### Transaction lease and stale-handle protection

- Every standalone read/write and every `transaction(fn)` goes through a FIFO
  gate in `DbClient`, so RPCs arriving during a transaction wait for COMMIT
  instead of interleaving on the same connection.
- The callback runs inside `AsyncLocalStorage`. A nested `db.transaction()` is
  rejected with `NESTED_TRANSACTION_LEASE`; calling plain `db.read()`/`db.write()`
  inside the callback is rejected with `DB_LEASE_VIOLATION` (use the `tx` handle).
- **Actor-owned lease token.** `txBegin` generates a random UUID (`randomUUID()`)
  in the DB actor and returns it as `leaseToken`. Every scoped statement
  (`tx.read()` → `execService {sql, params, leaseToken}`), `txCommit` and
  `txRollback` must carry that exact token. The actor compares it with its
  single `activeLease` before executing anything:
  - unknown/foreign token while another lease is active or after it ended →
    `DB_LEASE_EXPIRED` (`details.reason = "token_mismatch"` or
    `"no_active_lease"`);
  - `txBegin` while a lease is active → `NESTED_TRANSACTION_LEASE`;
  - standalone statement while a lease is active → `DB_LEASE_HELD`;
  - legacy `tx: true` without a token → `DB_LEASE_EXPIRED`
    (`details.reason = "missing_lease_token"`).
- The token is invalidated by the actor on COMMIT, on ROLLBACK and also on a
  failed COMMIT (deferred-check failure rolls back and clears the lease), so a
  retained old token can never join a later transaction.
- **Client-side handle closing.** The `tx` object handed to the callback is
  closed when the callback finishes (before COMMIT is sent). Any retained
  reference fails fast with `DB_LEASE_EXPIRED`
  (`details.reason = "client_handle_closed"`) and is never sent to the actor;
  the actor-side token check still protects the protocol independently (tested
  via `test.actorCall` / `DbClient.actorCall`).
- Auto-wrapped single-statement writes use an actor-internal lease token that
  is never exposed to any client.
- `DbClient.actorCall()` / the test-only `test.actorCall` RPC send raw ops straight
  to the actor protocol (allowlisted ops only) so tests can verify the actor
  rejects stale tokens without relying on the client-side closed handle.

## Data model (migration v1)

| Table                 | Purpose                                                                                                                              | Key invariants                                                                                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema_migrations`   | Applied migration versions                                                                                                           | Static allowlisted migrations only                                                                                                                                                                                                                                         |
| `source_revisions`    | Seed rows `src-rev-1`, `src-rev-2`                                                                                                   | Append-only triggers on UPDATE/DELETE                                                                                                                                                                                                                                      |
| `guides`              | Guide identity: `id`, `slug` UNIQUE, `title`, `created_at`, `archived_at`                                                            | Slug pattern validated by service                                                                                                                                                                                                                                          |
| `guide_versions`      | Identity, status, pinned source revision, immutable `content_snapshot` JSON and `content_hash`, publication metadata                 | Insert only as `draft` with empty publication metadata; identity/content columns immutable; versions cannot be deleted; publication metadata set once on `in_review → published`; status transitions restricted; snapshot CHECK (`json_valid`, object root, array `items`) |
| `guide_version_items` | Pinned refs: `(guide_version_id, position)` UNIQUE, `item_type` in `source_revision`/`note`, XOR between `source_revision_id`/`note` | Append-only (no UPDATE/DELETE); CHECK enforces type/payload consistency; FK to `source_revisions` and `guide_versions`                                                                                                                                                     |
| `test_commit_probe`   | Test-only deferred probe                                                                                                             | A `FAIL_COMMIT_HOOK` row aborts COMMIT                                                                                                                                                                                                                                     |
| `test_tx_ledger`      | Test-only ledger for lease/crash/shutdown tests                                                                                      | Written inside explicit transactions                                                                                                                                                                                                                                       |

Status machine implemented by `guide_versions_guard_update`:

```
draft ──► draft | in_review
in_review ──► in_review | published   (published requires published_at set in the same UPDATE)
published ──► published | needs_review | outdated | archived
needs_review ──► needs_review | outdated | archived
outdated ──► outdated | archived
archived ──► archived
```

`guides.publish` marks any previously `published` version of the guide
`outdated` and then publishes the `in_review` version, in one transaction.
`content_snapshot` has the shape `{"items":[{"position":0,"itemType":"note","note":"..."},{"position":1,"itemType":"source_revision","sourceRevisionId":"src-rev-1"}]}`.

## RPC protocol (JSONL over stdio)

One UTF-8 JSON object per line; diagnostics never go to stdout.

- **Ready handshake** (first stdout line):
  `{"type":"ready","protocol":1,"pid":123,"node":"v26.15.0","sqlite":"3.54.1","dbPath":"...","pragmas":{...},"migrations":{"applied":[1],"newlyApplied":[1]},"rpcTimeoutMs":10000}`
- **Request**: `{"id": <string|number>, "method": "<name>", "params": {...}}`
- **Success**: `{"id":..., "ok":true, "result": ...}`
- **Error**: `{"id":..., "ok":false, "error":{"code":"...","message":"...","details":{...}}}`
- **Limits**: request line and response ≤ 4 MiB; FIFO queue up to 256 pending
  requests (`maxQueue`) and a hard 8 MiB UTF-8 queued-byte budget
  (`maxQueuedBytes`); a request that would exceed either queue cap is rejected
  with `OVERLOADED` before it is queued or started. Stdin (readline) is paused
  at 1 MiB queued bytes and resumed at 256 KiB; up to 64 started handlers
  (`maxInflight`). The per-request **response deadline** defaults to 10 s
  and can be lowered with
  `D0A_RPC_TIMEOUT_MS` (50..60000, exposed as `rpcTimeoutMs` in the ready
  handshake). Unknown methods → `METHOD_NOT_FOUND`; malformed frames →
  `INVALID_JSON` / `INVALID_REQUEST`; duplicate outstanding id →
  `DUPLICATE_REQUEST_ID` (answered with `id: null` so the original request's
  pending reply is not hijacked); excess load → `OVERLOADED`; oversized
  request → `REQUEST_TOO_LARGE`; shutdown while queued → `SHUTTING_DOWN`.

### REQUEST_TIMEOUT semantics (response deadline, not cancellation)

- `REQUEST_TIMEOUT` means only that the router stopped waiting for the handler
  after `timeoutMs` and sent the caller **one** error response with
  `details: {method, timeoutMs, cancelled: false}` and a message stating that
  the request is **NOT cancelled** and may still complete (including writes).
- The handler keeps running. It keeps its `inflight` slot, its active request
  id (`activeIds`, `pendingIds`) and its `running` entry until its promise
  actually settles; queued requests are not started until a slot is genuinely
  free, so real concurrency never exceeds `maxInflight` even after a burst of
  timeouts.
- A late result/error from a timed-out handler is **suppressed** (at most one
  response per request). When it settles, the router logs `rpc_late_settle`
  (`responseSent: false`, `action: "slot_released_without_retry"`) and releases
  the slot exactly once. The id stays reserved until then; duplicate requests
  with the same id are rejected with `DUPLICATE_REQUEST_ID`.
- The router performs **no automatic retries** and implements **no
  cancellation**. A delayed write may therefore commit after the caller has
  already received `REQUEST_TIMEOUT`; a caller-side retry of a non-idempotent
  operation could duplicate it. Idempotency keys / real cancellation are not
  implemented in D0a and remain later work.
- `rpc_timeout_pending` is logged at timeout time; neither event logs payload
  data.
- On graceful shutdown (`stop()` + `drain()`), queued requests are rejected
  with `SHUTTING_DOWN` and `drain()` waits for every started handler, including
  timed-out ones, to settle (the sidecar's shutdown itself caps the drain wait
  at 5 s before closing the DB and exiting).

### Desktop-exposed methods

| Method               | Params                                                                                                                      | Result                                                                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `health`             | `{}`                                                                                                                        | `{status:"ok", ready:true, pid, protocol:1, uptimeMs, node, sqliteVersion, txActive}` — answered synchronously on the sidecar main thread, never touches the DB actor, so it stays responsive while the actor worker is blocked or a transaction lease is held |
| `guides.createDraft` | `{slug, title, items:[{type:"note",note} \| {type:"source_revision",sourceRevisionId}], sourceRevisionId?, changeSummary?}` | `{guideId, slug, title, versionId, versionNo, status:"draft", contentHash, itemCount}`                                                                                                                                                                         |
| `guides.submit`      | `{slug, versionNo}`                                                                                                         | `{guideId, slug, versionId, versionNo, status:"in_review", contentHash}`; only `draft → in_review`                                                                                                                                                             |
| `guides.publish`     | `{slug, versionNo, publishedBy?}`                                                                                           | `{guideId, slug, versionId, versionNo, status:"published", publishedAt, publishedBy, contentHash}`; previous published version becomes `outdated`                                                                                                              |
| `guides.list`        | `{query?, limit?}`                                                                                                          | `{query, guides:[{id, slug, title, latestPublishedVersionNo, latestVersionStatus, latestPublishedAt, versionCount}]}`; summaries only, no notes; search matches title, slug and latest published/needs_review snapshot with `instr(casefold(x), casefold(?))`  |

### Test-only methods (allowlisted in `index.mjs`, not used by the UI)

`test.commitHookFailure`, `test.holdTransaction {ms, id?}`,
`test.busyDb {ms}`, `test.execSql {sql, params?}` (raw service-mode SQL through
guard + actor to simulate direct-SQL bypass), `test.integrityCheck`,
`test.probeAuthorizer {sql}` (raw `db.exec` in service mode bypassing the JS
guard to exercise the SQLite authorizer), `test.pragmas`,
`test.actorCall {op, ...payload}` (raw DB actor protocol op from the allowlist
`txBegin`, `txCommit`, `txRollback`, `execService`, `probeAuthorizer`,
`testBusy`, `integrityCheck`, `getPragmas`; used to verify actor-side lease
token enforcement and raw transaction chains).

### Error codes

`INVALID_INPUT`, `NOT_FOUND`, `STATE_CONFLICT`, `SQL_GUARD_DENIED` (details:
`reason`, `keyword`), `SQL_FORBIDDEN`, `CONSTRAINT_VIOLATION` (details:
`pgCode:"23514"`, optional `constraint`, `deferred`, `sqliteCode`),
`CONSTRAINT_UNIQUE` (`23505`), `CONSTRAINT_FOREIGN_KEY` (`23503`),
`CONSTRAINT_NOT_NULL` (`23502`), `DB_BUSY`, `DB_LEASE_HELD`,
`DB_LEASE_VIOLATION`, `NESTED_TRANSACTION_LEASE`, `DB_LEASE_EXPIRED` (details:
`reason`: `client_handle_closed` | `no_active_lease` | `token_mismatch` |
`missing_lease_token`), `DB_ACTOR_EXITED`, `REQUEST_TOO_LARGE`, `INVALID_JSON`,
`INVALID_REQUEST`, `DUPLICATE_REQUEST_ID`, `OVERLOADED`, `METHOD_NOT_FOUND`,
`REQUEST_TIMEOUT`, `SHUTTING_DOWN`, `SQLITE_ERROR`, `SERIALIZATION_ERROR`,
`RESPONSE_TOO_LARGE`, `INTERNAL_ERROR`. Trigger messages follow
`constraint:<name>: <human message>` and are mapped to the structured error
shape.

### Deferred validation details

- **`guide_version_content_hash_match`** — `sidecar/src/content-hash.mjs`
  defines the single algorithm used by both sides:
  `computeContentHash(snapshotText) = "sha256:" + SHA-256(UTF-8 bytes of the
exact content_snapshot string).digest("hex")` (64 lowercase hex). The guides
  service writes versions with `computeContentHash(snapshot)`; the DB actor's
  `assertGuideContentHashes(db)` recomputes the digest from the stored
  `content_snapshot` text for **every** row in `guide_versions` (all statuses,
  including `draft`) before COMMIT. Malformed values (e.g. `sha256:x`, wrong
  case, missing prefix) and digests of a different snapshot are rejected with
  `CONSTRAINT_VIOLATION` (`constraint: "guide_version_content_hash_match"`,
  `deferred: true`, `pgCode: "23514"`, `details.guideVersionId` and for a
  mismatch `details.expected` / `details.actual`). Direct-SQL writes and raw
  actor transactions cannot persist a false digest, move it to `in_review` or
  publish it; the whole transaction rolls back and the token is invalidated.
- **`guide_version_snapshot_items_match_trg`** — every non-draft version's
  `content_snapshot.items` must exactly mirror the pinned
  `guide_version_items` rows (count, positions, item type, source revision /
  note text, keys). Checked after the content hash check, so snapshot-mismatch
  fixtures use real SHA-256 digests.
- **`test_commit_probe_no_fail`** — test-only probe
  (`FAIL_COMMIT_HOOK` row aborts COMMIT), checked first.
- SQLite cannot express PostgreSQL `DEFERRABLE` constraint triggers, so all
  three checks run in the DB actor inside the open transaction immediately
  before COMMIT; a failure triggers ROLLBACK and the actor clears the lease.

## Repository layout

```
experiments/d0-desktop-poc/
├─ package.json / pnpm-lock.yaml / pnpm-workspace.yaml   isolated from root workspace
├─ vite.config.ts / tsconfig.json / index.html
├─ src/                         React + Vite + TS UI (App.tsx, rpc.ts, styles.css, main.tsx)
├─ sidecar/src/
│  ├─ index.mjs                 entrypoint: open DB, ready handshake, handlers, graceful shutdown
│  ├─ rpc-router.mjs            JSONL framing, limits, queue/backpressure, timeout, structured errors
│  ├─ sql-guard.mjs             tokenizer + single-statement service SQL allow-list
│  ├─ db-client.mjs             worker client, FIFO lease gate, AsyncLocalStorage lease context
│  ├─ db-actor.mjs              worker owning node:sqlite; pragmas, authorizer, lease tokens, txn control, exec
│  ├─ migrations.mjs            static allowlisted schema v1 with triggers/constraints/seeds
│  ├─ content-hash.mjs          shared SHA-256 content_hash algorithm (format + compute)
│  ├─ deferred-checks.mjs       commit-time checks (probe, content hash, snapshot/pinned items)
│  ├─ guides-service.mjs        guides slice + test-only helpers
│  ├─ errors.mjs / logger.mjs   AppError + stderr JSONL logging
├─ sidecar/test/                12 test files, 45 tests (node:test)
├─ src-tauri/
│  ├─ Cargo.toml / Cargo.lock / build.rs / tauri.conf.json / capabilities/default.json
│  ├─ icons/                    32x32.png, 128x128.png, 128x128@2x.png, icon.ico
│  ├─ src/main.rs / lib.rs      Tauri entry, #[tauri::command] rpc + sidecar_status, RunEvent::Exit shutdown
│  ├─ src/sidecar.rs            SidecarManager: spawn, ready, routing, restart backoff, shutdown
│  └─ tests/sidecar_tests.rs    4 Rust tests (fake sidecar + real sidecar roundtrip)
├─ README.md / RESULTS.md
.github/workflows/d0a-desktop-poc.yml   Windows CI workflow for the experiment
```

## Getting started

Prerequisites: Node **26.15.0** (built-in `node:sqlite`; the sidecar has zero
runtime npm dependencies), pnpm 12.29.0 (root `packageManager`), and for the
desktop shell Rust stable (MSVC toolchain on Windows) with Tauri prerequisites
(WebView2 runtime, MSVC build tools).

```powershell
cd experiments/d0-desktop-poc
pnpm install --frozen-lockfile
pnpm sidecar:test        # node --test sidecar/test  -> 45 tests
pnpm build               # tsc --noEmit && vite build -> dist/
pnpm tauri dev           # dev: Vite + Rust shell; sidecar resolved at ../sidecar/src/index.mjs
pnpm tauri build --no-bundle   # release exe without installer (bundle.active=false)
```

Sidecar standalone: `node sidecar/src/index.mjs --db <path>` (or env
`D0A_DB_PATH`; default `<os.tmpdir()>/stalcraft-d0a-poc/d0a.sqlite`). Send
JSONL requests on stdin; diagnostics are JSONL on stderr.
Environment: `D0A_RPC_TIMEOUT_MS` (50..60000, default 10000) sets the
per-request response deadline (never a cancellation; see
[REQUEST_TIMEOUT semantics](#request_timeout-semantics-response-deadline-not-cancellation)).

Rust shell environment overrides: `D0A_NODE_BIN` (default `node`),
`D0A_SIDECAR_ENTRY` (default: bundled `../sidecar/src/index.mjs` or repo
relative path), `D0A_DB_PATH` (optional). The supervisor spawns the process
directly, waits up to 20 s for `ready`, restarts with backoff 250 ms → 4 s
(doubling, capped) after unexpected exit, fails pending calls with
`SIDECAR_EXITED`, and on `RunEvent::Exit` closes stdin, waits up to 3 s for a
clean exit, then kills. Tauri commands: `rpc(method, params)` (runs on
`spawn_blocking`, 30 s Rust-side timeout) and `sidecar_status()`.

## Tests and the 16 bypass scenarios

Run: `node --test sidecar/test` from `experiments/d0-desktop-poc` (or
`pnpm sidecar:test`). Files (12, 47 tests): `guard.test.mjs` (7),
`sqlite-invariants.test.mjs` (10), `authorizer.test.mjs` (4),
`commit-hook.test.mjs` (2), `lease.test.mjs` (5),
`timeout-concurrency.test.mjs` (9), `limits-backpressure.test.mjs` (4),
`heartbeat.test.mjs` (1), `crash-restart.test.mjs` (1), `logging.test.mjs` (1),
`shutdown.test.mjs` (2), `config-failure.test.mjs` (1).

| #   | Bypass scenario                                                        | Tests                                                                                                                                           |
| --- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | JS SQL guard (SQL text tricks)                                         | `guard.test.mjs` (all 7 tests)                                                                                                                  |
| 2   | SQLite CHECK/UNIQUE/FK/append-only schema constraints                  | `sqlite-invariants.test.mjs` (version insert guard, immutability/no-delete, status machine, pinned items CHECK/UNIQUE/FK)                       |
| 3   | `trusted_schema=OFF`: builtin-only triggers work, schema UDFs rejected | `authorizer.test.mjs` last test; `sqlite-invariants.test.mjs` vertical slice uses top-level `casefold()`                                        |
| 4   | `OR REPLACE` / `recursive_triggers` bypass                             | `sqlite-invariants.test.mjs` "source_revisions is append-only…" (guard + raw `probeAuthorizer` OR REPLACE)                                      |
| 5   | PII/secret logging                                                     | `logging.test.mjs`                                                                                                                              |
| 6   | Crash-kill mid-transaction                                             | `crash-restart.test.mjs`                                                                                                                        |
| 7   | Nested transaction lease / interleaving / stale handles                | `lease.test.mjs` (DbClient unit + RPC-level FIFO + raw actor token tests)                                                                       |
| 8   | Bounded queue/backpressure, hard queued-byte cap, stdin pause/resume   | `limits-backpressure.test.mjs` (queue overflow + pause/resume) and `timeout-concurrency.test.mjs` (hard UTF-8 byte budget + burst admission)    |
| 9   | Oversized request > 4 MiB                                              | `limits-backpressure.test.mjs` (plus malformed frames / invalid requests / timeout)                                                             |
| 10  | Authorizer rejects PRAGMA/ATTACH/DROP/VACUUM in service mode           | `authorizer.test.mjs` (guard layer + engine layer via `test.probeAuthorizer`)                                                                   |
| 11  | Integrity check after restart                                          | `crash-restart.test.mjs` (`PRAGMA integrity_check` = `ok`)                                                                                      |
| 12  | Commit-hook failure                                                    | `commit-hook.test.mjs` (service + raw actor protocol token invalidation) + `sqlite-invariants.test.mjs` deferred cases + Rust real-sidecar test |
| 13  | Guide snapshot refs mismatch / false content_hash via direct SQL       | `sqlite-invariants.test.mjs` deferred snapshot/pinned-items test + both `content_hash` tests (real SHA-256 fixtures)                            |
| 14  | Heartbeat/health during busy actor                                     | `heartbeat.test.mjs`                                                                                                                            |
| 15  | Graceful shutdown                                                      | `shutdown.test.mjs` (idle + drain in-flight transaction)                                                                                        |
| 16  | Corrupt/unwritable DB config fails clearly                             | `config-failure.test.mjs` (directory path, corrupt file, parent-is-file, fresh DB afterwards)                                                   |

Rust tests: `cargo test --locked` in `src-tauri/` — 3 fake-sidecar supervisor
tests (roundtrip/errors, crash + restart backoff, missing entry/node) and 1
real sidecar roundtrip test (skipped only if the sidecar entry is absent).

### Audit regression coverage (follow-up to the independent D0a review)

| Audit finding                                               | Regression tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Stale transaction handle could enter a later transaction | `lease.test.mjs`: "stale tx handle is closed after its transaction…" (save `tx1`, finish, use inside `tx2` → `DB_LEASE_EXPIRED`, tx2 data unchanged, tx2 commits; rollback also closes the handle); "DB actor rejects stale and foreign lease tokens directly on its protocol" (raw `txBegin` tokens A/B/C/D: no read/write/commit/rollback with stale/foreign/bogus/missing tokens, `DB_LEASE_EXPIRED`, `DB_LEASE_HELD`, `NESTED_TRANSACTION_LEASE`, rollback invalidation, rows intact); "parallel RPC FIFO with a failing transaction and stale token rejection through test.actorCall" (process-level FIFO + rollback + stale token via actor protocol)                                                                                                                                                                                                        |
| 2. Timeout released capacity while work continued           | `timeout-concurrency.test.mjs`: `maxInflight=1` never-settling handler blocks the next request until real settlement; `maxInflight=2` + 20 queued requests after timeouts never exceed real concurrency 2 and preserve FIFO; queue overflow → `OVERLOADED` and overloaded requests never start; late completion releases the slot exactly once and a delayed write executes/commits once (no automatic retry, no second response); graceful router `stop()`/`drain()` waits for timed-out handlers; duplicate id rejected while handler still active; process-level chain `timeout → late write commits → slot released → next transaction succeeds` (sidecar with `D0A_RPC_TIMEOUT_MS=400`); updated `limits-backpressure.test.mjs` asserts timed-out handler keeps slot/id (`inflight=1`, `activeIds=1`, `running=1`, `timedOutPending=1`) and `cancelled:false` |
| 3. `content_hash` not verified against the snapshot         | `sqlite-invariants.test.mjs`: "content_hash deferred check: real SHA-256 passes, malformed and wrong-snapshot digests are rejected even for drafts" (`sha256:x`, other-snapshot digest, uppercase hex, missing prefix, empty → `CONSTRAINT_VIOLATION` / `guide_version_content_hash_match` / `deferred:true` / `pgCode:23514`, rollback; real digest passes draft→in_review→published); "content_hash check blocks direct-SQL in_review/publish transactions and rolls them back fully" (raw actor transaction with false digest cannot move to `in_review`; publish + outdated switch roll back atomically; token stale; `PRAGMA integrity_check` = `ok`; next correct operation succeeds); service identity test in vertical slice; `commit-hook.test.mjs` raw actor chain                                                                                       |
| 4. `maxQueuedBytes` declared but not enforced               | `timeout-concurrency.test.mjs`: hard UTF-8 byte admission cap when a request would exceed remaining queued bytes; burst test sends multiple JSONL frames in one write and verifies queuedBytes stays within budget, excess requests get `OVERLOADED` and rejected IDs are reusable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## CI (`.github/workflows/d0a-desktop-poc.yml`)

Triggers on PRs to `main` touching the experiment, pushes to
`spike/d0a-tauri-sidecar-sqlite`, and `workflow_dispatch`. Two `windows-latest`
jobs:

1. **sidecar** — pnpm 12.29.0, Node 26.15.0, `pnpm install --frozen-lockfile`,
   `node --test --test-reporter=spec sidecar/test`, `pnpm build`; uploads
   artifact `d0a-sidecar-logs` (versions, install log, test log, build log,
   dist listing) with `if: always()`.
2. **desktop-windows** — Rust stable MSVC + `swatinem/rust-cache`, frontend
   build, `cargo test --locked`, `pnpm tauri build --no-bundle`; uploads
   artifact `d0a-desktop-windows` (versions, logs, built exe info and the exe)
   with `if: always()`.

## Known limitations

- **PoC only**: no auth, encryption at rest, code signing, installer, bundled
  Node runtime, auto-update, telemetry or cloud sync. The default DB location
  is a per-user temp directory; the Node binary is resolved from `PATH`.
- **Test-only RPC methods** (`test.*`, including `test.actorCall`,
  `test.execSql`, `test.probeAuthorizer`, `test.holdTransaction`,
  `test.busyDb`) are compiled into the sidecar and must not ship in a product
  build without removal/gating. They still pass through the same SQL guard,
  authorizer and deferred checks; `test.probeAuthorizer` intentionally
  bypasses only the JS guard to exercise the SQLite authorizer.
- **Timeout is not cancellation**: `REQUEST_TIMEOUT` ends only the caller's
  wait. The handler keeps its slot and may still commit writes later; there
  are no automatic retries and no idempotency keys. A client that retries a
  timed-out mutation can duplicate it; real cancellation/idempotency is D0b+
  work.
- **Lease tokens are in-process capabilities**, not cryptographic user
  authentication: they are random actor-generated UUIDs kept in `DbClient`
  closures and validated by the actor; the JSONL stdio channel itself is
  trusted local IPC with no per-caller authorization. Auto-wrapped writes use
  an unexposed internal token.
- **Deferred checks live in the DB actor**, not in SQLite itself; they protect
  every service-mode path (service API, auto-wrapped direct writes, explicit
  transactions) but a hypothetical future internal-mode writer would have to
  call `runBeforeCommitChecks` itself (order: probe → content hash → snapshot
  refs).
- **`content_hash` scope**: it is the integrity digest of the exact stored
  `content_snapshot` UTF-8 string (`sha256:` + 64 lowercase hex). It is not a
  signature/MAC and does not canonicalize JSON: formatting/whitespace changes
  to the snapshot require recomputing the hash, and legacy rows written before
  this check with malformed hashes would block commits until fixed.
- **`trusted_schema=OFF`** forces schema objects to stay builtin-only;
  `casefold()` is a top-level UDF only. `lower()`/`LIKE` are ASCII-only, so
  search uses `instr(casefold(...), casefold(...))` and does not use indexes.
- **SQLite dialect differences** from PostgreSQL: ISO-8601 text timestamps,
  string ids generated in JS (`crypto.randomUUID()`), no `RETURNING`-heavy SQL,
  single writer, `STRICT` tables not used.
- **One migration (v1)**; no down migrations. Existing databases created by
  earlier D0a builds have no stored guides; if a database did contain
  `sha256:x`-style fixture rows, the new commit check would reject writes until
  those rows are removed (PoC DB lives in a temp directory).
- **Local Rust compilation was not possible in the authoring environment**
  (`x86_64-pc-windows-gnu` host without a linker); `windows-latest` CI with
  MSVC is the authoritative build/test environment.
- **Bundle disabled** (`bundle.active=false`): `tauri build --no-bundle` only;
  icon/identifier are placeholders for the experiment.
- Root repo CI also runs on the spike PR because it targets `main`; the
  experiment keeps its own lockfile/workspace and does not alter root jobs.

## Rollback

Delete the `spike/d0a-tauri-sidecar-sqlite` branch (and its Draft PR), or remove
`experiments/d0-desktop-poc/` and `.github/workflows/d0a-desktop-poc.yml`. No
`main` file, product module, migration or existing PR is modified.
