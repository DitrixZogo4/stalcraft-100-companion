# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-17 (этап 1 — качество кода и инфраструктура воркера, T-108)
**Этап:** 1 — каркас проекта, приватный доступ, CI, тесты и фоновый воркер (T-101…T-107 объединены в `main`; T-108 — на ревью)
**Ветка:** `feat/step-1-worker-quality-infrastructure` (от `main` `fe3baead2cc0621e28ad3805c638fc85a0b235ba`)
**Pull Request:** [#9](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/9) — `feat/step-1-worker-quality-infrastructure` → `main` (открыт, ожидает ревью ChatGPT; не смержен)

## 1. Состояние `main`

- `main` = `fe3baead2cc0621e28ad3805c638fc85a0b235ba` (merge PR #8, T-107). `main` напрямую не изменялся.
- Объединённые PR этапа 1: #2 (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`, T-101/T-109), #3 (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`, T-102), #4 (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`, T-103), #5 (`781a6d0f7e81f15d9578c38368efa53923dc3d6f`, T-104), #6 (`d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`, T-105), #7 (`63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`, T-106), #8 (`fe3baead2cc0621e28ad3805c638fc85a0b235ba`, T-107).
- T-107 закрыта: PR #8 объединён в `main`; CI run 49917346522 — все 6 jobs успешны.

## 2. Что сделано в T-108

### 2.1. Качество кода и конвенции коммитов

- **ESLint 9.39.5** — корневой `eslint.config.mjs` (flat config) на весь монорепозиторий: `eslint-config-next` 16.5.2 (`core-web-vitals` + `typescript`; совместим с Next.js 16.5.2 и TS 6.0.3), `typescript-eslint` 8.76.0 (peer `typescript >=4.8.4 <6.1.0`, предупреждений о версии TS нет), `globals` 16.4.0, `eslint-config-prettier` 10.2.0 последним. `settings.next.rootDir = "apps/web"`. Скрипты `pnpm lint`, `pnpm lint:fix` (ESLint CLI, не `next lint`). Игноры: `node_modules`, `.next`, `.next-bak`, `dist`, `out`, `build`, `coverage`, `playwright-report`, `test-results`, `blob-report`, `.workbuddy-ai`, `.pnpm-store`, `packages/db/drizzle`, `next-env.d.ts`, `*.tsbuildinfo`.
- **Prettier 3.10.3** — `.prettierrc.json` (`printWidth: 100`, `tabWidth: 2`, `semi`, `doubleQuote`, `trailingComma: "all"`, `arrowParens: "always"`, `endOfLine: "lf"`), `.prettierignore` (генераты, `pnpm-lock.yaml`, `packages/db/drizzle`, `next-env.d.ts`, `*.tsbuildinfo`, `.env*`). Скрипты `pnpm format`, `pnpm format:check`; существующие исходники и документация отформатированы.
- **Commitlint + Husky** — `commitlint.config.mjs` (`@commitlint/config-conventional`; типы `feat`, `fix`, `docs`, `test`, `ci`, `build`, `refactor`, `perf`, `chore`, `revert`, `style`; `header-max-length: 100`; `subject-empty: never`), `@commitlint/cli@21.3.0`, `@commitlint/config-conventional@21.3.0`, `husky@9.1.7` (`prepare: "husky"`, `.husky/commit-msg` → `pnpm exec commitlint --edit "$1"`). В `Dockerfile` — `HUSKY=0`.

### 2.2. Миграция `0012_job_runs_monitor_jobs`

- `packages/db/src/schema/enums.ts`: `job_type` (`source_monitor`, `change_detect`, `impact_analyze`, `backup`, `export`, `link_check`, `promo_expiry`, `other`), `job_run_status` (`running`, `ok`, `error`, `skipped`).
- `packages/db/src/schema/jobs.ts`: `job_runs` (`id uuidv7 PK`, `job_type NOT NULL`, `monitor_job_id` FK → `monitor_jobs` `ON DELETE SET NULL`, `queue_job_id text NULL`, `started_at NOT NULL`, `finished_at NULL`, `status NOT NULL DEFAULT 'running'`, `stats jsonb NOT NULL DEFAULT '{}'`, `error text NULL`, `created_at NOT NULL`; индексы `(job_type, started_at DESC)`, `(monitor_job_id, started_at DESC)`, `(status)`), минимальная `monitor_jobs` (`source_id` FK → `sources` `ON DELETE CASCADE`, `schedule_cron`, `is_enabled`, `config`, `last_run_id` FK → `job_runs` `ON DELETE SET NULL`, `last_run_at`, `next_run_at`, `created_at`/`updated_at`, `UNIQUE (source_id, schedule_cron)`). Циклическая ссылка описана через `AnyPgColumn`.
- SQL: `packages/db/drizzle/0012_job_runs_monitor_jobs.sql` (сгенерирован Drizzle, переименован), журнал `meta/_journal.json`, снапшот `meta/0012_snapshot.json`, down-SQL `drizzle/down/0012_job_runs_monitor_jobs.down.sql`.
- `packages/db/tests/helpers.ts`: `EXPECTED_TABLE_COUNT = 62`, `EXPECTED_MIGRATION_COUNT = 13`.
- `packages/db/tests/migrations.test.ts`: счётчик ENUM 29, rollback-сценарии для `0012`/`0011`/`0010`, проверки появления/исчезновения `job_runs` и `monitor_jobs`.
- `packages/db/tests/integrity.test.ts`: блок «job_runs and monitor_jobs (T-108)» — значения по умолчанию и ENUM, `UNIQUE (source_id, schedule_cron)`, каскад `sources → monitor_jobs`, `SET NULL` для `monitor_jobs.last_run_id` и `job_runs.monitor_job_id`, индексы и метки ENUM.

### 2.3. Воркер: pg-boss 12.42.2, журнал `job_runs`, graceful shutdown

- `apps/worker/package.json`: зависимости `pg-boss@12.42.2` (точный пин), `drizzle-orm@0.45.4`, `@stalcraft/db`, `@stalcraft/shared` (workspace), dev `vitest@5.1.2`, `@types/node@26.6.12`; скрипты `dev`, `start`, `typecheck`, `test`, `test:unit`, `test:integration`.
- `apps/worker/src/config.ts` — `loadWorkerConfig(env)`: `DATABASE_URL` (обязателен), `WORKER_SMOKE_JOB` (`true`/`false`, по умолчанию `false`), `WORKER_PG_BOSS_SCHEMA` (по умолчанию `pgboss`, regex-валидация идентификатора), `WORKER_CONCURRENCY` (1..10, по умолчанию 1), `WORKER_SHUTDOWN_TIMEOUT_MS` (1000..60000, по умолчанию 10 000).
- `apps/worker/src/logger.ts` — JSON-логи `{ service, event, timestamp, ...fields }` с уровнями info/warn/error и подменяемым sink.
- `apps/worker/src/errors.ts` — `sanitizeErrorMessage` (строки подключения, Bearer/Basic, пароли/секреты/токены/authorization, секретные query-параметры → `***`; обрезка до 500 символов).
- `apps/worker/src/queues.ts` — `WORKER_SMOKE_QUEUE = "worker_smoke"`, опции очереди (`retryLimit: 3`, `retryDelay: 2`, `retryBackoff: true`, `retryDelayMax: 60`, `expireInSeconds: 60`, `deleteAfterSeconds: 7 дней`), `buildWorkOptions(concurrency)` (`batchSize: 1`, `localConcurrency`, `pollingIntervalSeconds: 2`).
- `apps/worker/src/job-runs.ts` — `startJobRun` (`running` + `queue_job_id`), `completeJobRun` (`ok` + `finished_at` + `stats`), `failJobRun` (`error` + `finished_at` + `stats` + очищенный `error`), `getJobRunsByQueueJobId`.
- `apps/worker/src/run-job.ts` — `processTrackedJob`: строка `job_runs` на каждую попытку pg-boss, `stats` с `attempt` и `durationMs`, логи `job_started`/`job_completed`/`job_failed`, проброс ошибки в pg-boss для ретраев; повторная доставка создаёт новую строку с тем же `queue_job_id`.
- `apps/worker/src/worker-smoke.ts` — `worker_smoke` (`job_type: "other"`, валидация payload `source`/`requestedAt`, `stats: { smoke: true, source }`), ставится в очередь только при `WORKER_SMOKE_JOB=true`.
- `apps/worker/src/worker.ts` — `createPgBoss` (схема `pgboss`, `application_name: "stalcraft-worker"`, `max: 5`, `connectionTimeoutMillis: 10_000`, `schedule: false`), `createWorker` (`start` идемпотентен, `boss.start({ attempts: 2 })`, `createQueue`, `boss.work`, `enqueueSmokeJob` только при запущенном воркере, `stop` с мемоизацией и `boss.stop({ graceful: true, timeout, close: true })`, закрытие только собственного пула БД, события `pgboss_error`/`pgboss_warning`).
- `apps/worker/src/index.ts` — загрузка `.env`, конфигурация, `SIGTERM`/`SIGINT`, события `startup`, `shutdown`, `shutdown_completed`, `job_started`, `job_completed`, `job_failed`, `startup_failed`, `shutdown_failed`; без `process.exit()` до завершения async shutdown; при фатальной ошибке — `process.exitCode = 1`.
- `apps/worker/vitest.config.ts`, `apps/worker/tests/helpers.ts` (guard `TEST_DATABASE_URL` `*_test`, пересоздание схемы, применение миграций, capturing logger, `waitFor`), `tests/unit/{errors,config,logger}.test.ts` (10 тестов), `tests/integration/{test-database-guard,worker}.test.ts` (6 тестов).

### 2.4. Dockerfile и Docker Compose

- `Dockerfile`: `ENV HUSKY=0`; stage `worker-deps` (`pnpm install --frozen-lockfile --prod --filter @stalcraft/worker...`); stage `worker` на `node:26.15.0-bookworm-slim` (`NODE_ENV=production`, `USER node`, `CMD ["node", "apps/worker/src/index.ts"]`, копируются `apps/worker/src`, `packages/db/src`, `packages/shared/src`).
- `compose.yaml`: worker получает `DATABASE_URL` и `WORKER_SMOKE_JOB: ${WORKER_SMOKE_JOB:-false}`, зависит от `postgres` (`service_healthy`) и `migrate` (`service_completed_successfully`); web-зависимости, volumes и loopback-порты не изменялись; новых сервисов нет.
- `.env.example`: `WORKER_SMOKE_JOB=false` с комментарием.

### 2.5. CI (`.github/workflows/ci.yml`)

- Сохранены jobs T-107: `typecheck-build`, `unit`, `migrate-check`, `integration`, `e2e`, `docker-smoke`.
- Добавлены: `lint` (`pnpm lint`), `format-check` (`pnpm format:check`), `commitlint` (`if: github.event_name == 'pull_request'`, `fetch-depth: 0`, `commitlint --from BASE_SHA --to HEAD_SHA --verbose`).
- `unit`: `pnpm test:unit` теперь включает worker (24 core + 10 web + 10 worker).
- `integration`: `pnpm test:integration` включает worker integration (60 db + 12 core + 18 web + 6 worker).
- `docker-smoke`: env `WORKER_SMOKE_JOB: "true"`; проверка существования `job_runs` после `migrate`; шаг «Verify worker smoke job completed and recorded in job_runs» (строка `job_runs` `ok`/`other`/`error IS NULL`/`finished_at IS NOT NULL`/`stats->>'smoke' = true`, `queue_job_id` = `pgboss.job.id` со статусом `completed`, в `public` нет таблиц pg-boss, worker продолжает работать, логи содержат `smoke_job_enqueued`/`job_started`/`job_completed` с тем же `queueJobId`); шаг «Verify worker restarted and job_runs history survived restart» (строка `job_runs` до рестарта сохранилась, после рестарта новый успешный smoke-запуск с новым `queue_job_id`, `ok`-строк ≥ 2, нет строк `job_runs` без задания pg-boss, worker запущен); шаг «Verify worker graceful shutdown (SIGTERM)» (`docker compose stop -t 30 worker`, статус `exited`, код `0`, логи `shutdown` и `shutdown_completed`, без `shutdown_failed`); прежние проверки PostgreSQL/MinIO/web и persistence сохранены.

### 2.6. Документация

- `README.md`: статус (PR #8 объединён, T-108 на ревью), команды `lint`/`format`/`worker`, разделы «Воркер, очередь pg-boss и журнал job_runs (T-108)» и «Качество кода и конвенции коммитов (T-108)», обновлённые разделы БД (62 таблицы, 13 миграций, 60 DB-тестов), Docker Compose (реальный worker, `WORKER_SMOKE_JOB`), тестирование (44 unit, 96 integration, 6 E2E), CI (новые jobs и расширенный `docker-smoke`), стек.
- `docs/TASKS.md`: T-107 → `done` (merge commit PR #8 `fe3baead2cc0621e28ad3805c638fc85a0b235ba`), T-108 → `review`, уточнения в T-105 и T-701.
- `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`: актуализированы под T-108.
- `docs/ARCHITECTURE.md`: строка CI/CD и статического анализа, подраздел «Реализация очереди и воркера (T-108)».
- `docs/DATA_MODEL.md`: дополнение T-108 в шапке, примечание о реализации в §10, пункт 13 в §12.

## 3. Какие файлы созданы / изменены

| Файл                                                                                                                       | Действие           | Назначение                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------- |
| `eslint.config.mjs`, `.prettierrc.json`, `.prettierignore`                                                                 | созданы            | ESLint 9 flat config, Prettier 3                                                                    |
| `commitlint.config.mjs`, `.husky/commit-msg`                                                                               | созданы            | Conventional Commits и git-хук                                                                      |
| `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`                                                                    | изменены           | Скрипты `lint`/`format`/`prepare`, devDependencies, `pg-boss` в `minimumReleaseAgeExclude`          |
| `packages/db/src/schema/enums.ts`, `packages/db/src/schema/jobs.ts`, `schema/index.ts`                                     | изменены / создан  | ENUM `job_type`/`job_run_status`, таблицы `job_runs`/`monitor_jobs`                                 |
| `packages/db/drizzle/0012_job_runs_monitor_jobs.sql`, `meta/*`, `down/0012_*.down.sql`                                     | созданы            | Миграция 0012, снапшот, журнал, down-SQL                                                            |
| `packages/db/tests/helpers.ts`, `migrations.test.ts`, `integrity.test.ts`                                                  | изменены           | Счётчики 62/13, rollback и integrity-тесты `job_runs`/`monitor_jobs`                                |
| `packages/db/src/client.ts`                                                                                                | изменён            | Исправление `prefer-const` по ESLint                                                                |
| `apps/worker/package.json`, `tsconfig.json`, `vitest.config.ts`                                                            | изменены / создан  | Зависимости (pg-boss 12.42.2), скрипты, конфигурация тестов                                         |
| `apps/worker/src/{index,config,logger,errors,queues,job-runs,run-job,worker-smoke,worker}.ts`                              | изменены / созданы | Реальный воркер: конфигурация, pg-boss, `job_runs`, smoke-задание, graceful shutdown                |
| `apps/worker/tests/helpers.ts`, `tests/unit/*`, `tests/integration/*`                                                      | созданы            | 10 unit + 6 integration тестов воркера                                                              |
| `Dockerfile`, `compose.yaml`, `.env.example`                                                                               | изменены           | Stage `worker`, production-зависимости, `USER node`, `DATABASE_URL`/`WORKER_SMOKE_JOB`, зависимости |
| `.github/workflows/ci.yml`                                                                                                 | изменён            | Jobs `lint`, `format-check`, `commitlint`; расширенный `docker-smoke`                               |
| `README.md`, `docs/TASKS.md`, `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md` | изменены           | Документация T-108                                                                                  |

## 4. Проверки: что реально выполнено

Окружение: Windows, Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), Playwright **1.66.0** + Chromium headless shell 160, **Docker-демон локально отсутствует**.

| Проверка                | Команда                                                                    | Результат                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Установка               | `pnpm install --frozen-lockfile`                                           | ✅ lockfile актуален, `prepare` (husky) отрабатывает                                                                                                                       |
| ESLint                  | `pnpm lint`                                                                | ✅ 0 ошибок/предупреждений                                                                                                                                                 |
| Prettier                | `pnpm format:check`                                                        | ✅ `All matched files use Prettier code style!`                                                                                                                            |
| Commitlint / Husky      | `commitlint --from main --to HEAD`, проверка хука `commit-msg`             | ✅ валидные сообщения проходят, невалидные отклоняются                                                                                                                     |
| Typecheck               | `pnpm typecheck`                                                           | ✅ все пакеты, включая `apps/worker`                                                                                                                                       |
| Build                   | `pnpm build`                                                               | ✅ production-сборка Next.js                                                                                                                                               |
| `db:check` / drift      | `pnpm db:check`, `pnpm --filter @stalcraft/db generate`                    | ✅ `Everything's fine`; `No schema changes`                                                                                                                                |
| Миграция 0012           | `pnpm db:migrate`, `pnpm test:db`                                          | ✅ применена (13 миграций); up/down и rollback проверены тестами                                                                                                           |
| Unit без БД             | `pnpm test:unit`                                                           | ✅ **44/44** (24 core + 10 web + 10 worker)                                                                                                                                |
| Integration             | `pnpm test:integration`                                                    | ✅ **96/96** (60 db + 12 core + 18 web + 6 worker) на PostgreSQL 18.7                                                                                                      |
| E2E                     | `pnpm test:e2e`                                                            | ✅ **6/6** тестов (8 сценариев), Chromium                                                                                                                                  |
| Worker smoke (локально) | `WORKER_SMOKE_JOB=true pnpm --filter @stalcraft/worker start`              | ✅ `startup` → `smoke_job_enqueued` → `job_started` → `job_completed`; строка `job_runs` `ok` с `queue_job_id` = `completed` в `pgboss.job`; таблицы pg-boss не в `public` |
| Prod-install воркера    | `pnpm install --frozen-lockfile --prod --filter @stalcraft/worker...`      | ✅ 28 пакетов, включая `pg-boss@12.42.2`, `drizzle-orm@0.45.4`, `@stalcraft/db`, `@stalcraft/shared`                                                                       |
| Compose / YAML          | `docker compose -f compose.yaml config --quiet`, `actionlint`, `yaml-lint` | ✅ без замечаний; shell-блоки workflow проверены `bash -n`                                                                                                                 |
| `main`                  | GitHub API                                                                 | ✅ `fe3baead2cc0621e28ad3805c638fc85a0b235ba` (merge PR #8)                                                                                                                |
| GitHub Actions (PR #9)  | CI run (уточняется после запуска)                                          | ⏳ ожидается завершение всех jobs, включая `lint`, `format-check`, `commitlint`, `docker-smoke`                                                                            |

### Не проверено локально / ограничения

- Docker-демона локально нет: сборка образа `worker` и сквозные проверки `docker-smoke` (smoke job в Compose, сохранность `job_runs` после рестарта, `docker compose stop` с кодом `0`) подтверждаются в CI job `docker-smoke`.
- Планировщик и адаптеры источников не реализованы (T-701); в очереди только тестовое задание `worker_smoke` (включается `WORKER_SMOKE_JOB=true`).
- Игровых модулей нет — воркер не выполняет игровых задач.

## 5. Что требует проверки ChatGPT

1. **Границы объёма:** T-108 в ветке `feat/step-1-worker-quality-infrastructure` от `main` `fe3baead…`; `main` не изменялся; нет merge; нет Redis/RabbitMQ; нет игровых модулей, мониторинга источников, парсеров, T-701; версии Node/Next/React/TS/PostgreSQL не менялись; существующие миграции и тесты T-107 не удалены и не ослаблены; реальных секретов нет.
2. **Линтер/форматтер/коммиты:** ESLint 9 flat config на весь монорепозиторий, совместимость `eslint-config-next@16.5.2` + TS 6.0.3 без предупреждений, `eslint-config-prettier` последним, CLI вместо `next lint`; Prettier 3 + `.prettierignore` (генераты, lockfile, миграции); Conventional Commits + commitlint + Husky (`commit-msg`); CI job `commitlint` проверяет все коммиты PR от base до head.
3. **Миграция 0012:** структура `job_runs` и минимальной `monitor_jobs` соответствует `DATA_MODEL.md` (ENUM, FK, `ON DELETE`, `UNIQUE`, индексы с `DESC`), есть down-SQL, `db:check` и drift-проверка чистые, журнал/снапшот согласованы.
4. **Воркер:** один долгоживущий `PgBoss` в схеме `pgboss`; очередь с явной политикой ретраев/backoff и ограниченной конкурентностью; `job_runs` пишется на каждую попытку с реальным ID pg-boss, при ошибке — безопасный ограниченный `error` и проброс ошибки в pg-boss; ретраи не портят историю; `worker_smoke` только при `WORKER_SMOKE_JOB=true`; логи структурированные и без секретов; graceful shutdown по `SIGTERM`/`SIGINT` без двойного запуска и без раннего `process.exit()`; ненулевой код выхода при фатальной ошибке старта.
5. **Dockerfile / Compose:** worker-stage ставит production-зависимости (включая `pg-boss`), имеет доступ к `@stalcraft/db` и `@stalcraft/shared`, работает от `node`; в Compose worker получает `DATABASE_URL` и зависит от `postgres` healthy и `migrate` completed; web-зависимости, volumes и loopback-порты не ослаблены; новых сервисов нет.
6. **CI:** сохранены все jobs T-107; добавлены `lint`, `format-check`, `commitlint`; `docker-smoke` проверяет `job_runs`, завершение `worker_smoke` с ID pg-boss, что worker продолжает работать, сохранность истории после рестарта и graceful shutdown; все jobs зелёные.
7. **Тесты:** 44 unit (без БД), 96 integration (PostgreSQL 18, включая 60 db и 6 worker), 6 E2E; guard `*_test` для integration; тесты T-107 не ослаблены.
8. **Документация:** README, TASKS (T-107 `done` с merge commit PR #8, T-108 `review`), PROJECT_STATUS, AI_HANDOFF, ARCHITECTURE, DATA_MODEL.

## 6. Какой следующий шаг

1. ChatGPT проверяет PR T-108; замечания вносятся в ветку `feat/step-1-worker-quality-infrastructure`.
2. Владелец выполняет merge PR в `main`.
3. Следующая задача — **T-701**: планировщик pg-boss и адаптеры источников (на базе готовой инфраструктуры T-108: схема `pgboss`, журнал `job_runs`, `monitor_jobs`).
