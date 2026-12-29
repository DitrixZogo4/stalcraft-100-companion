# D0 acceptance closure results

Branch: `spike/d0-acceptance-closure` (Draft PR #53 → base
`spike/d0b-windows-installer`, **not `main`**).

Code commit for the measurements below:
`9f67217f7bf88c86bb57189ed075f3d684f5600b`.
Hosted Windows CI run on that code commit:

- **D0 Acceptance Closure push run #1 — ID `52622491948`**: completed /
  success, **23/23 steps success**.
- Artifact **`d0-acceptance-artifacts`** ID **`18186393338`**,
  **22,513 bytes**, digest
  `sha256:52184d8a92a2b699ee3b5b306cdd675a537d60100e210c5879e78497813965ee`;
  downloaded, **24/24 `SHA256SUMS.txt` entries verified** (25 files including
  `SHA256SUMS.txt`).
- PR run #2 (`52622607003`) on the same code commit failed in the pre-existing
  timing-sensitive D0b test `timeout-concurrency.test.mjs`
  (`process-level chain`, 400 ms deadline) while it ran concurrently with the
  push run. This was unrelated to the acceptance experiments; the new
  acceptance workflow was narrowed to the production bundle guard plus the new
  acceptance comparisons, and the final HEAD was re-verified by fresh push and
  PR runs (IDs in PR #53 checks and the final report).

Environment for the reported measurements (hosted runner, **not** a clean
Windows 11 VM): Windows Server 2025 Datacenter 10.0.26100, 4 vCPU
(INTEL XEON PLATINUM 8573C), 16,379 MiB RAM, Node.js 26.15.0, npm-bundled
tooling, SQLite 3.54.1, Node ABI 147.

## 1. Packaging comparison (actual builds and runs)

Fixture: `acceptance/fixtures/minimal-sidecar.cjs` +
`minimal-worker.cjs` (worker_threads owner opens `node:sqlite`, writes a probe
row, runs `PRAGMA integrity_check`). Every variant was actually built and run;
15 cold-start samples each; cold-start wall is process spawn → successful
self-test exit. The official pinned `node.exe` is 99,943,752 bytes, SHA-256
`0f5adbd4ce3862a1e2105a32f0eeef8343ce57292547ca2e41b2f82ffb86dc73`.

| Variant                | Tool / runtime                           | Build & run                                                               | worker_threads                                         | node:sqlite                 | Runtime exact 26.15.0    | Deployed bytes                                              | Cold-start wall p50 / p95 (ms)        |
| ---------------------- | ---------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------- | ------------------------ | ----------------------------------------------------------- | ------------------------------------- |
| `node.exe + resources` | official Node 26.15.0 (pinned)           | PASS                                                                      | PASS                                                   | PASS (3.54.1, integrity ok) | YES                      | 99,948,481 (95.32 MiB: node.exe 99,943,752 + scripts 4,729) | 131.9 / 142.0 (internal 55.7 / 61.9)  |
| Node SEA               | Node 26.15.0 `--build-sea` (no postject) | PASS                                                                      | PASS (worker embedded as SEA asset, extracted to TEMP) | PASS (3.54.1, integrity ok) | YES                      | 100,090,696 (95.45 MiB single exe)                          | 135.4 / 176.7 (internal 59.4 / 101.6) |
| pkg-compatible         | `@yao-pkg/pkg@6.27.0`                    | PASS with `node26-win-x64`; exact `node26.15.0-win-x64` target **FAILED** | PASS (worker read from snapshot, extracted to TEMP)    | PASS (3.54.1, integrity ok) | **NO — runtime 26.15.1** | 101,644,331 (96.94 MiB single exe)                          | 168.8 / 239.7 (internal 74.6 / 146.1) |

Exact `pkg` target error preserved verbatim: `No available node version
satisfies 'v26.15.0'` (exit status 2). `@yao-pkg/pkg` 6.27.0 resolved its
functional `node26-win-x64` base to Node **26.15.1**, so the pkg-compatible
path cannot satisfy the pinned Node 26.15.0 requirement without changing the
runtime pin.

Update/file-replacement observations:

- **node.exe + resources**: runtime and sidecar JS files are replaced
  independently; JS-only updates do not rebuild `node.exe`; D0b NSIS updater
  replaces the runtime/resources; raw footprint ~95 MiB compresses to ~30 MiB
  NSIS. Runtime version is pinned by SHA-256.
- **SEA**: single ~95 MiB executable; changing JS/worker requires re-running
  `--build-sea` and replacing the whole executable; SEA main is treated as
  CommonJS by Node 26.15.0 (`import` syntax failed unless converted/bundled to
  CJS); worker script must be embedded as an asset and extracted to a temp file
  for `new Worker()`.
- **pkg**: single ~97 MiB executable; whole-exe replacement; worker must be
  bundled as a pkg asset and extracted from the snapshot; base binary downloaded
  by pkg-fetch during build; runtime patch version differs (26.15.1).

**Conclusion:** keep the current D0b `node.exe + resources` packaging. It is
the only variant that pins exact Node 26.15.0 with SHA-256 verification while
keeping sidecar JS independently replaceable and producing the already verified
~30 MiB NSIS installer. Node SEA is the closest future single-exe alternative
(exact runtime works, slightly lower cold start than pkg, ~95 MiB raw), but it
adds worker-asset extraction and whole-exe rebuild/replace complexity with no
size win. `@yao-pkg/pkg` 6.27.0 is functionally usable only with Node 26.15.1
and is larger/slower; it is not adopted. No production bundle change was made.

## 2. SQLite driver comparison (`node:sqlite` vs `better-sqlite3 13.2.0`)

Same worker_threads owner pattern, same schema (`guides`, `guide_versions`,
`guide_version_items`), same seed (100 guides / 500 versions / 6000 items),
same PRAGMAs (`journal_mode=WAL`, `foreign_keys=ON`,
`recursive_triggers=ON`, `busy_timeout=5000`, `synchronous=FULL`,
`trusted_schema=OFF`) and same workload (24 readers × 10 = 240 reads;
8 writers × 15 = 120 write transactions). Latency is main-thread send →
worker response (includes queue/IPC wait), nearest-rank percentiles.
`better-sqlite3` was installed only in an isolated work directory; production
bundle untouched.

| Metric                                            | `node:sqlite` (Node 26.15.0 built-in)               | `better-sqlite3@13.2.0`                                                                                                                                                           |
| ------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime / SQLite version                          | Node 26.15.0 / 3.54.1                               | Node 26.15.0 / 3.54.1                                                                                                                                                             |
| Read p50 / p95 / p99 (ms)                         | 4.753 / 9.920 / 9.986                               | 4.847 / 9.738 / 9.935                                                                                                                                                             |
| Read errors                                       | 0                                                   | 0                                                                                                                                                                                 |
| Write p50 / p95 / p99 (ms)                        | 4.821 / 35.924 / 42.521 (max 47.093)                | 4.654 / 9.555 / 9.858 (max 9.920)                                                                                                                                                 |
| Write errors                                      | 0                                                   | 0                                                                                                                                                                                 |
| Lost guides / versions / items / writes           | 0 / 0 / 0 / 0                                       | 0 / 0 / 0 / 0                                                                                                                                                                     |
| Duplicate slugs / versions                        | 0 / 0                                               | 0 / 0                                                                                                                                                                             |
| Counts after workload (guides / versions / items) | 220 / 620 / 7440                                    | 220 / 620 / 7440                                                                                                                                                                  |
| `PRAGMA integrity_check`                          | ok                                                  | ok                                                                                                                                                                                |
| Dependency footprint                              | 0 bytes (built into Node)                           | package 27,782,215 B (26.50 MiB; `node_modules` 28,203,385 B); `prebuilds/win32-x64.node` 2,021,888 B, SHA-256 `2442992c114c9dcaa299c2495370f09a890e02706e96c642f9f8d61ce2998848` |
| Windows x64 packaging                             | built into bundled `node.exe`; no extra native file | third-party native `.node` addon tied to Node ABI 147; package ships all platform prebuilds; requires real addon file on disk/controlled extraction                               |

Observation: read latency is effectively equal (within run noise). In this
worker-serialized workload `better-sqlite3` had lower write p95/p99
(9.6/9.9 ms vs 35.9/42.5 ms) while `node:sqlite` still stayed far within the D0
write target (p95 ≤ 1000 ms); both had zero errors/loss/duplication and
integrity ok. Because D0b uses no third-party native addon, avoids a 26.5 MiB
extra dependency (1.93 MiB win32-x64 addon) and ABI coupling, and passes all
functional/performance requirements, **current implementation remains
`node:sqlite`**; no production replacement is made by this single benchmark.

## 3. Heartbeat during import/parse

Dataset: deterministic JSONL, 100 guides / 500 versions / 6000 note items,
3,262,012 bytes, SHA-256
`073b856c117f380fa829b33c6cdce0d773ebdeca8a9203d3bfc371356cf7aab1`.
Test-only RPC `test.importGuidesJsonl` parses/prepares each line in the sidecar
main thread with `setImmediate` yields, then writes all guides/versions/items
through the real DB actor transaction lease. While import runs, the driver
sends `health` RPC every 10 ms.

| Metric                                         | Value                               | Criterion    | Result |
| ---------------------------------------------- | ----------------------------------- | ------------ | ------ |
| Heartbeat samples                              | 78 (0 failed), 10 ms interval       | —            | —      |
| p50                                            | 0.401 ms                            | —            | —      |
| p95                                            | 0.687 ms                            | ≤ 100 ms     | PASS   |
| p99 / max                                      | 2.104 / 2.104 ms                    | max ≤ 500 ms | PASS   |
| Mean                                           | 0.462 ms                            | —            | —      |
| Parse/prepare phase                            | 35.74 ms (yielding)                 | —            | —      |
| DB actor write phase                           | 1076.36 ms                          | —            | —      |
| Import RPC total                               | 1112.15 ms                          | —            | —      |
| Guides / versions / published versions / items | 100 / 500 / 500 / 6000              | exact        | PASS   |
| Lost guides / versions / items                 | 0 / 0 / 0                           | 0            | PASS   |
| Duplicate slugs / versions                     | 0 / 0                               | 0            | PASS   |
| `PRAGMA integrity_check`                       | `["ok"]`                            | ok           | PASS   |
| Shutdown after import                          | exit 0, `shutdown_complete.ok=true` | —            | PASS   |

No event-loop blocking was observed with chunked parsing + `setImmediate`
yields; the test-only handler is in `sidecar/src/test-service.mjs`, absent from
the production bundle (guard `testMethods: []`, 13 production methods).

## 4. Clean Windows 11 VM/Sandbox

**BLOCKED / NOT VERIFIED.** Read-only availability check on the authoring host
found Windows Home edition (`EditionID Core`, display version 26H2, build
26300.10253), non-elevated shell, no `WindowsSandbox.exe`, optional-feature
query requires elevation, no configured Hyper-V VM (`vmms` absent, `vmcompute`
stopped/manual, no VirtualBox/VMware/QEMU), no Docker/PostgreSQL commands.
WSL is present but is not a clean Windows 11 VM/Sandbox and was not started.
No optional features were enabled and no reboot was performed. Hosted
`windows-latest` (Windows Server 2025) is **not** a clean Windows 11 VM and does
not replace this criterion. Owner runbook:
`acceptance/CLEAN_WINDOWS_VM_RUNBOOK.md`.

## 5. D0 criteria status snapshot

| Criterion                                                           | Status                                           | Evidence                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------- |
| D0a vertical slice, IPC, DB actor, invariants                       | PASS                                             | PR #51 / D0b runs (Node + Rust tests)                       |
| D0b NSIS installer ≤ 60 MiB                                         | PASS                                             | 29.99 MiB N=0.1.0, D0b PR #52 run #16                       |
| D0b bundled Node 26.15.0, no system Node                            | PASS                                             | pinned SHA-256, bundled test + clean-PATH E2E               |
| Backup/restore, WAL, crash/kill, updater N→N+1, strict shutdown ACK | PASS                                             | D0b PR #52 runs #16/#17/#18/#19, 26/26 steps each           |
| Packaging comparison SEA / pkg / node.exe + resources               | PASS (comparison completed; baseline kept)       | this report, CI run #1, artifact `18186393338`              |
| SQLite `node:sqlite` vs `better-sqlite3 13.x`                       | PASS (comparison completed; current driver kept) | this report, CI run #1                                      |
| Heartbeat during backup/export/verify/restore                       | PASS                                             | D0b performance suite, run #16 (p95 0.449 ms, max 0.472 ms) |
| Heartbeat during import/parse p95 ≤100 ms / max ≤500 ms             | PASS                                             | this report (p95 0.687 ms, max 2.104 ms, 78 samples)        |
| Cold start ≤2 s (30 samples, hosted reference)                      | PASS (hosted only)                               | D0b run #16 p95 346.1 ms / median 285.9 ms                  |
| Clean Windows 11 x64 VM/Sandbox protocol                            | BLOCKED / NOT VERIFIED                           | no clean VM/Sandbox available; runbook prepared             |
| WebView2 absence / embedded bootstrapper path                       | NOT VERIFIED                                     | runner has WebView2 158.0.4370.61                           |
| Interactive GUI flows                                               | NOT VERIFIED                                     | only headless RPC + short windowed smoke                    |
| Production update signing                                           | BLOCKED (release blocker)                        | only ephemeral CI test key used                             |
| Authenticode code signing                                           | BLOCKED (release blocker)                        | no certificate configured                                   |

Gate B remains **not issued**; ADR-0035 remains `proposed`; D1 not started; no
product modules modified; `main` unchanged.
