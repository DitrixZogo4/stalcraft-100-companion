# D0 acceptance closure benchmarks

Isolated acceptance experiments for the remaining D0 pass/fail criteria. None
of these scripts modifies the production sidecar bundle or the installed D0b
application.

## Scripts

Run from `experiments/d0-desktop-poc/` on Windows x64 with Node 26.15.0:

```powershell
node scripts/fetch-node.mjs   # official Node 26.15.0, SHA-256 verified -> src-tauri/resources/node/node.exe

node scripts/acceptance/run-import-parse-heartbeat.mjs `
  --output-dir <artifacts> --work-dir <work>

node scripts/acceptance/run-sqlite-driver-benchmark.mjs `
  --output-dir <artifacts> --work-dir <work>

node scripts/acceptance/run-packaging-comparison.mjs `
  --output-dir <artifacts> --work-dir <work>
```

Work directories (databases, copied runtimes, npm installs, pkg cache) are kept
outside the uploaded artifact directory. Reports and logs are written to
`--output-dir`:

- `heartbeat-import-parse-summary.json`, `heartbeat-import-parse.csv`,
  `logs/heartbeat-import-sidecar-stderr.log`
- `sqlite-driver-comparison.json`, `sqlite-driver-comparison.csv`,
  `logs/better-sqlite3-install.log`
- `packaging-comparison.json`, `packaging-comparison.csv`,
  `logs/packaging-*.log`

## Methods

### Packaging comparison

Common minimal fixture `acceptance/fixtures/minimal-sidecar.cjs` +
`minimal-worker.cjs`: main thread spawns a `worker_threads` worker that opens
`node:sqlite`, writes a probe row, runs `integrity_check` and reports back.
Actual builds and runs:

1. **node.exe + resources** — pinned official `node.exe` + both fixture files.
2. **Node SEA** — `node.exe --build-sea=sea-config.json` (Node 26.15.0 builds
   the SEA directly; `postject` is not used). Worker script is embedded as a
   SEA asset and extracted to a temp file at runtime.
3. **pkg-compatible** — `@yao-pkg/pkg@6.27.0`. Worker is bundled as a pkg asset
   and extracted from the snapshot at runtime. Both an exact
   `node26.15.0-win-x64` target attempt (recorded verbatim) and the functional
   `node26-win-x64` target are tested.

15 cold-start samples per variant measure wall time from process spawn to
successful self-test exit, plus the fixture's internal startup time.

### SQLite driver comparison

`acceptance/bench/sqlite-driver-worker.mjs` runs one connection owner in a
`worker_threads` worker for each driver:

- built-in `node:sqlite` on Node 26.15.0;
- `better-sqlite3@13.2.0`, installed only under the isolated work directory
  (`npm install --prefix ... --no-save`).

Identical schema, seed (100 guides / 500 versions / 6000 items), PRAGMA
baseline (`journal_mode=WAL`, `foreign_keys=ON`, `recursive_triggers=ON`,
`busy_timeout=5000`, `synchronous=FULL`, `trusted_schema=OFF`), and workload
(24 readers × 10 = 240 reads; 8 writers × 15 = 120 write transactions) are
executed. Latency is measured from request send to worker response and
reported with nearest-rank p50/p95/p99.

### Heartbeat during import/parse

`run-import-parse-heartbeat.mjs` generates a deterministic JSONL dataset:
100 guides, 500 versions, 6000 note items (about 3–4 MB). The test-only RPC
`test.importGuidesJsonl` (in `sidecar/src/test-service.mjs`, excluded from the
production bundle) parses and prepares each line in the sidecar main thread,
yielding with `setImmediate`, then writes all rows through the real DB actor
transaction lease. While the import runs, the driver sends `health` RPC every
10 ms and records latency, then checks counts, duplicates, lost records and
`PRAGMA integrity_check`.

## CI

`.github/workflows/d0-acceptance.yml` runs all three comparisons on hosted
`windows-latest`, runs the production bundle guard (proving the test-only import
handler is excluded and the production RPC surface is unchanged), and uploads
reports/logs/checksums as `d0-acceptance-artifacts`. The full D0a/D0b sidecar
suite remains owned by the D0b workflow on PR #52; it is not duplicated here
because its 400 ms timeout-concurrency case is sensitive to concurrent hosted
runner load. Hosted Windows Server 2025 is not a clean Windows 11 VM/Sandbox;
see `CLEAN_WINDOWS_VM_RUNBOOK.md`.
