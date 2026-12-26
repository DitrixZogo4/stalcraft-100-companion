# Data-quality checks

T-205 adds a read-only integrity report over the application database. The check is intended to catch inconsistent content and operational records before they are used by the companion UI.

## Run locally

Apply migrations to a disposable or development PostgreSQL 18 database, then run:

```bash
pnpm db:migrate
pnpm data-quality:check
```

The command opens a repeatable-read, read-only transaction. It does not update, repair, archive, publish, or delete application data. Any error-level issue makes the command exit with code 1. Warning-level findings are printed but do not fail the run.

CI runs the same command in the independent **Data-quality checks (PostgreSQL 18)** job against a newly migrated database. The integration suite also inserts synthetic invalid rows inside a transaction and rolls the transaction back.

## Checks

| Check                       | Severity / rule                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claim evidence              | A claim with no `claim_sources` row is a warning while confidence is `unconfirmed`; any higher confidence without evidence is an error.                                                                                   |
| Source and evidence URLs    | URL syntax must be absolute HTTP(S), include a hostname, contain no credentials, whitespace, or control characters. No DNS or HTTP request is made.                                                                       |
| Snapshot/source references  | A `claim_sources.snapshot_id` must belong to its own `source_id`; a `change_events.source_id` must match the source owning its snapshot.                                                                                  |
| Manual owner observation    | `manual_owner_observation` must never have a `source_snapshots` row or a `monitor_jobs` schedule. Manual evidence must include a non-empty quote or locator and use the exact protected `manual://owner-observation` URL. |
| Monitor job last run        | `monitor_jobs.last_run_id`, when present, must point to a `job_runs` row whose `monitor_job_id` is the same monitor job.                                                                                                  |
| Quest dependencies          | Active `prerequisite` and `unlocks` edges between non-archived quests must be acyclic. `excludes` and `alternative` relationships are not dependency edges.                                                               |
| Review item lifecycle       | `resolved`/`rejected` review items require `resolved_at` and a non-empty `resolution_note`; `open`/`in_progress` items must not have `resolved_at`.                                                                       |
| Job and backup lifecycle    | A `running` job/backup run must not have `finished_at`; terminal statuses must have it.                                                                                                                                   |
| Guide publication lifecycle | A guide version with status `published` must have `published_at`.                                                                                                                                                         |

Issues identify the affected entity type and ID. Messages contain no source body, credentials, or raw database errors.

## Boundaries

- This is syntax and database-integrity validation, not a link checker. It does not resolve DNS or request external URLs.
- Real game-source URLs and their license/usage conditions remain subject to owner verification in T-206. A syntactically valid URL is not proof that a source is official, current, reachable, or permitted.
- `manual_owner_observation` is never polled. The checks explicitly fail if a snapshot exists for it.
- Findings are reported, never auto-corrected. No claims are promoted, no guides are published, and no content rows are changed.
- Fixture defects in integration tests are isolated in a transaction and rolled back.

## Current command and CI ownership

- Implementation: `packages/db/src/data-quality.ts`
- CLI: `packages/db/src/scripts/data-quality.ts`
- Tests: `packages/db/tests/data-quality.test.ts`
- Root command: `pnpm data-quality:check`
- CI job: `Data-quality checks (PostgreSQL 18)`
