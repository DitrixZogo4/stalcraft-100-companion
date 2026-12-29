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
  checks (PostgreSQL `DEFERRABLE` constraint-trigger equivalent).
- **Single-writer DB actor** in a `worker_threads` worker; main thread keeps a
  FIFO transaction-lease gate plus `AsyncLocalStorage` lease context.
- **JSONL RPC router** with 4 MiB request/response limits, bounded queue and
  in-flight count, stdin pause/resume backpressure, per-request timeout,
  structured errors, stderr-only JSONL logging (no payload data).
- **Tauri 2 Rust supervisor** — direct `std::process::Command` spawn (no shell
  plugin), ready handshake, response routing by id, restart with capped
  exponential backoff, graceful stdin-close shutdown on app exit.
- **React + Vite + TypeScript UI** with only two Tauri commands: `rpc` and
  `sidecar_status`.
- **32 Node tests** (`node:test`, zero test dependencies) including one test or
  more for each of the 16 bypass scenarios in the D0a brief, plus **4 Rust
  tests** and a Windows CI workflow that builds the Tauri executable, runs all
  tests, and uploads logs/artifacts.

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

| Layer                                           | Where                                                       | What it stops                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. JS SQL guard                                 | `sidecar/src/sql-guard.mjs` (also re-run in the actor)      | Multi-statement SQL (including comments hiding `;`), `PRAGMA`, `ATTACH`/`DETACH`, `VACUUM`, `REINDEX`, `ANALYZE`, `EXPLAIN`, transaction control, DDL, `REPLACE`, `INSERT/UPDATE OR REPLACE`, empty/malformed statements. Single statement only: `SELECT`/`VALUES`/`WITH` (read) or `INSERT`/`UPDATE`/`DELETE` (write).                                               |
| 2. SQLite authorizer                            | `db-actor.mjs` `authorizer()`                               | Even with the JS guard bypassed: only SELECT/READ/FUNCTION/INSERT/UPDATE/DELETE are allowed in service mode. Everything else (PRAGMA, ATTACH, DETACH, BEGIN/COMMIT/ROLLBACK/SAVEPOINT, CREATE/DROP/ALTER, VACUUM, REINDEX, ANALYZE, `load_extension`) is denied by SQLite with `SQL_FORBIDDEN` (`authorization denied`, errcode 23).                                  |
| 3. Schema constraints and builtin-only triggers | `sidecar/src/migrations.mjs`                                | Append-only `source_revisions`, `guide_version_items`, no-delete/immutability and status machine for `guide_versions`, CHECK/FK/UNIQUE constraints. Triggers use only builtins (`RAISE`, `json_valid`, `json_extract`) so they keep working with `trusted_schema=OFF`.                                                                                                |
| 4. Deferred commit checks                       | `sidecar/src/deferred-checks.mjs` in DB actor before COMMIT | PostgreSQL `DEFERRABLE INITIALLY DEFERRED` constraint-trigger equivalents: `guide_version_snapshot_items_match_trg` (snapshot items must mirror pinned rows exactly) and the test-only `test_commit_probe_no_fail`. On failure the actor rolls back the whole transaction and returns `CONSTRAINT_VIOLATION` with `details.constraint` and `details.deferred = true`. |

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

### Transaction lease

- Every standalone read/write and every `transaction(fn)` goes through a FIFO
  gate in `DbClient`, so RPCs arriving during a transaction wait for COMMIT
  instead of interleaving on the same connection.
- The callback runs inside `AsyncLocalStorage`. A nested `db.transaction()` is
  rejected with `NESTED_TRANSACTION_LEASE`; calling plain `db.read()`/`db.write()`
  inside the callback is rejected with `DB_LEASE_VIOLATION` (use the `tx` handle).
- The DB actor independently rejects a transaction-scoped statement without an
  active lease (`NO_ACTIVE_TRANSACTION`) and rejects a non-lease statement while
  a lease is held (`DB_LEASE_HELD`).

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
  `{"type":"ready","protocol":1,"pid":123,"node":"v26.15.0","sqlite":"3.54.1","dbPath":"...","pragmas":{...},"migrations":{"applied":[1],"newlyApplied":[1]}}`
- **Request**: `{"id": <string|number>, "method": "<name>", "params": {...}}`
- **Success**: `{"id":..., "ok":true, "result": ...}`
- **Error**: `{"id":..., "ok":false, "error":{"code":"...","message":"...","details":{...}}}`
- **Limits**: request line and response ≤ 4 MiB; FIFO queue up to 256 requests,
  8 MiB queued bytes; up to 64 in-flight handlers; stdin (readline) paused at
  1 MiB queued and resumed at 256 KiB; per-request timeout 10 s
  (`REQUEST_TIMEOUT`, the handler may still finish in the background). Unknown
  methods → `METHOD_NOT_FOUND`; malformed frames → `INVALID_JSON` /
  `INVALID_REQUEST`; excess load → `OVERLOADED`; oversized request →
  `REQUEST_TOO_LARGE`; shutdown while queued → `SHUTTING_DOWN`.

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
guard to exercise the SQLite authorizer), `test.pragmas`.

### Error codes

`INVALID_INPUT`, `NOT_FOUND`, `STATE_CONFLICT`, `SQL_GUARD_DENIED` (details:
`reason`, `keyword`), `SQL_FORBIDDEN`, `CONSTRAINT_VIOLATION` (details:
`pgCode:"23514"`, optional `constraint`, `deferred`, `sqliteCode`),
`CONSTRAINT_UNIQUE` (`23505`), `CONSTRAINT_FOREIGN_KEY` (`23503`),
`CONSTRAINT_NOT_NULL` (`23502`), `DB_BUSY`, `DB_LEASE_HELD`,
`DB_LEASE_VIOLATION`, `NESTED_TRANSACTION_LEASE`, `NO_ACTIVE_TRANSACTION`,
`DB_ACTOR_EXITED`, `REQUEST_TOO_LARGE`, `INVALID_JSON`, `INVALID_REQUEST`,
`OVERLOADED`, `METHOD_NOT_FOUND`, `REQUEST_TIMEOUT`, `SHUTTING_DOWN`,
`SQLITE_ERROR`, `SERIALIZATION_ERROR`, `RESPONSE_TOO_LARGE`, `INTERNAL_ERROR`.
Trigger messages follow `constraint:<name>: <human message>` and are mapped to
the structured error shape.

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
│  ├─ db-actor.mjs              worker owning node:sqlite; pragmas, authorizer, txn control, exec
│  ├─ migrations.mjs            static allowlisted schema v1 with triggers/constraints/seeds
│  ├─ deferred-checks.mjs       commit-time checks (snapshot/pinned items + test probe)
│  ├─ guides-service.mjs        guides slice + test-only helpers
│  ├─ errors.mjs / logger.mjs   AppError + stderr JSONL logging
├─ sidecar/test/                9 test files, 32 tests (node:test)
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
pnpm sidecar:test        # node --test sidecar/test  -> 32 tests
pnpm build               # tsc --noEmit && vite build -> dist/
pnpm tauri dev           # dev: Vite + Rust shell; sidecar resolved at ../sidecar/src/index.mjs
pnpm tauri build --no-bundle   # release exe without installer (bundle.active=false)
```

Sidecar standalone: `node sidecar/src/index.mjs --db <path>` (or env
`D0A_DB_PATH`; default `<os.tmpdir()>/stalcraft-d0a-poc/d0a.sqlite`). Send
JSONL requests on stdin; diagnostics are JSONL on stderr.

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
`pnpm sidecar:test`). Files: `guard.test.mjs`, `sqlite-invariants.test.mjs`,
`authorizer.test.mjs`, `commit-hook.test.mjs`, `lease.test.mjs`,
`heartbeat.test.mjs`, `crash-restart.test.mjs`, `limits-backpressure.test.mjs`,
`logging.test.mjs`, `shutdown.test.mjs`, `config-failure.test.mjs`.

| #   | Bypass scenario                                                        | Tests                                                                                                                     |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 1   | JS SQL guard (SQL text tricks)                                         | `guard.test.mjs` (all 7 tests)                                                                                            |
| 2   | SQLite CHECK/UNIQUE/FK/append-only schema constraints                  | `sqlite-invariants.test.mjs` (version insert guard, immutability/no-delete, status machine, pinned items CHECK/UNIQUE/FK) |
| 3   | `trusted_schema=OFF`: builtin-only triggers work, schema UDFs rejected | `authorizer.test.mjs` last test; `sqlite-invariants.test.mjs` vertical slice uses top-level `casefold()`                  |
| 4   | `OR REPLACE` / `recursive_triggers` bypass                             | `sqlite-invariants.test.mjs` "source_revisions is append-only…" (guard + raw `probeAuthorizer` OR REPLACE)                |
| 5   | PII/secret logging                                                     | `logging.test.mjs`                                                                                                        |
| 6   | Crash-kill mid-transaction                                             | `crash-restart.test.mjs`                                                                                                  |
| 7   | Nested transaction lease / interleaving                                | `lease.test.mjs` (DbClient unit + RPC-level FIFO)                                                                         |
| 8   | Bounded queue/backpressure, stdin pause/resume                         | `limits-backpressure.test.mjs` (queue overflow process test + router unit pause/resume)                                   |
| 9   | Oversized request > 4 MiB                                              | `limits-backpressure.test.mjs` (plus malformed frames / invalid requests / timeout)                                       |
| 10  | Authorizer rejects PRAGMA/ATTACH/DROP/VACUUM in service mode           | `authorizer.test.mjs` (guard layer + engine layer via `test.probeAuthorizer`)                                             |
| 11  | Integrity check after restart                                          | `crash-restart.test.mjs` (`PRAGMA integrity_check` = `ok`)                                                                |
| 12  | Commit-hook failure                                                    | `commit-hook.test.mjs` + `sqlite-invariants.test.mjs` deferred cases + Rust real-sidecar test                             |
| 13  | Guide snapshot refs mismatch via direct SQL                            | `sqlite-invariants.test.mjs` deferred snapshot/pinned-items test (count/ref/text mismatch + matching case)                |
| 14  | Heartbeat/health during busy actor                                     | `heartbeat.test.mjs`                                                                                                      |
| 15  | Graceful shutdown                                                      | `shutdown.test.mjs` (idle + drain in-flight transaction)                                                                  |
| 16  | Corrupt/unwritable DB config fails clearly                             | `config-failure.test.mjs` (directory path, corrupt file, parent-is-file, fresh DB afterwards)                             |

Rust tests: `cargo test --locked` in `src-tauri/` — 3 fake-sidecar supervisor
tests (roundtrip/errors, crash + restart backoff, missing entry/node) and 1
real sidecar roundtrip test (skipped only if the sidecar entry is absent).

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
- **Test-only RPC methods** (`test.*`) are compiled into the sidecar and must
  not ship in a product build without removal/gating.
- **Deferred checks live in the DB actor**, not in SQLite itself; they protect
  every service-mode path (service API, auto-wrapped direct writes, explicit
  transactions) but a hypothetical future internal-mode writer would have to
  call `runBeforeCommitChecks` itself.
- **`trusted_schema=OFF`** forces schema objects to stay builtin-only;
  `casefold()` is a top-level UDF only. `lower()`/`LIKE` are ASCII-only, so
  search uses `instr(casefold(...), casefold(...))` and does not use indexes.
- **SQLite dialect differences** from PostgreSQL: ISO-8601 text timestamps,
  string ids generated in JS (`crypto.randomUUID()`), no `RETURNING`-heavy SQL,
  single writer, `STRICT` tables not used.
- **One migration (v1)**; no down migrations. `guide_versions` keeps
  `published_at` for `outdated`/`needs_review`/`archived` rows; partial
  publication metadata is prevented by the service and triggers/CHECKs.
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
