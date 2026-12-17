# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-17 (этап 1 — качество кода и инфраструктура воркера, T-108)
**Текущий этап:** 1 — каркас проекта, приватный доступ, CI, тесты и фоновый воркер
**Ветка:** `feat/step-1-worker-quality-infrastructure` (от `main` `fe3baead2cc0621e28ad3805c638fc85a0b235ba`) → PR [#9](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/9) в `main` (открыт, ожидает ревью ChatGPT; не смержен)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 — `accepted`; PR #1 объединён (`b31fd4c156`), PR #2 объединён (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), PR #3 объединён (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`), PR #4 объединён (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`), PR #5 объединён (`781a6d0f7e81f15d9578c38368efa53923dc3d6f`), PR #6 объединён (`d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`), PR #7 объединён (`63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`), PR #8 объединён (`fe3baead2cc0621e28ad3805c638fc85a0b235ba`). ADR-0034 остаётся `proposed` до отдельного решения владельца.

## Сводка

| Направление                                     | Статус                                              | Комментарий                                                                                                                                                                                                                                        |
| ----------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Проектная документация                          | ✅ Готово (ревизия 4 утверждена)                    | README + 10 документов в `docs/`; этап 0 завершён; ADR-0034 предложен                                                                                                                                                                              |
| Архитектура                                     | ✅ Утверждена (ревизия 4)                           | Модульный монолит Next.js 16 + PostgreSQL 18 + воркер на pg-boss                                                                                                                                                                                   |
| Модель данных                                   | ✅ Утверждена (ревизия 4) + дополнения T-103, T-108 | 62 таблицы: 59 из T-102 + операционная `auth_login_attempts` (ADR-0034) + `job_runs` и `monitor_jobs` (T-108, миграция `0012`); служебные таблицы pg-boss — в отдельной схеме `pgboss`                                                             |
| Каркас монорепозитория (T-101)                  | ✅ Готово (PR #2 объединён)                         | `apps/web`, `apps/worker`, `packages/*`, pnpm workspace + lockfile, строгий TS                                                                                                                                                                     |
| Совместимость тулинга (T-109)                   | ✅ Подтверждена фактически (PR #2 объединён)        | Node 26.15.0, pnpm 12.29.0, Next.js 16.5.2, React 19.3.1, TypeScript 6.0.3                                                                                                                                                                         |
| PostgreSQL 18 + Drizzle + схема БД (T-102)      | ✅ Готово (PR #3 объединён)                         | 59 таблиц + 11 миграций, seed, интеграционные тесты БД; атомарность rollback исправлена                                                                                                                                                            |
| Приватная аутентификация владельца (T-103)      | ✅ Готово (PR #4 объединён)                         | Argon2id, серверные сессии, cookie, CSRF, rate limit в PostgreSQL, `/login`, `proxy.ts`, CLI bootstrap, миграция `0011`                                                                                                                            |
| `/api/health`, базовый layout, заглушка (T-104) | ✅ Готово (PR #5 объединён)                         | Публичный `GET /api/health` (`checkDatabaseHealth()`), 200/503, `Cache-Control: no-store`, без утечек; layout; защищённая главная                                                                                                                  |
| CI GitHub Actions (T-105)                       | ✅ Готово (PR #6 объединён)                         | `.github/workflows/ci.yml`; jobs обновлялись в T-107 (`unit`, `integration`, `e2e`) и T-108 (`lint`, `format-check`, `commitlint`, расширенный `docker-smoke`)                                                                                     |
| Docker Compose (T-106)                          | ✅ Готово (PR #7 объединён)                         | `compose.yaml` (`migrate`, `web`, `worker`, `postgres:18`, `minio`), Dockerfile'ы, порты на `127.0.0.1`, MinIO из исходников; в T-108 worker подключён к PostgreSQL (pg-boss, `job_runs`)                                                          |
| Тестовая инфраструктура (T-107)                 | ✅ Готово (PR #8 объединён)                         | Разделение `test:unit` / `test:integration` / `test:e2e` / `test`; в CI jobs `unit`, `integration`, `e2e`; `test:db`/`test:core`/`test:web` сохранены; в T-108 добавлены тесты воркера и БД                                                        |
| Качество кода и конвенции коммитов (T-108)      | 🟡 Выполнено, на ревью                              | ESLint 9.39.5 (flat config), Prettier 3.10.3, commitlint 21.3.0 + Husky 9.1.7, CI jobs `lint`, `format-check`, `commitlint`                                                                                                                        |
| Воркер, pg-boss и журнал `job_runs` (T-108)     | 🟡 Выполнено, на ревью                              | Миграция `0012_job_runs_monitor_jobs`; pg-boss 12.42.2 в схеме `pgboss`; `worker_smoke` только при `WORKER_SMOKE_JOB=true`; журнал `job_runs` с ID pg-boss и безопасным `error`; ретраи; structured logs; graceful shutdown; Dockerfile/compose/CI |
| Код игровых модулей                             | ⛔ Не начат                                         | Только каркас и заглушки; игровых данных нет                                                                                                                                                                                                       |
| GitHub-инфраструктура                           | ✅ Настроена                                        | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager                                                                                                                                                                           |
| Техническая защита `main`                       | ⚠️ Отсутствует                                      | API: `protected: false`; действует организационный контроль (ADR-0029)                                                                                                                                                                             |

## Этап 0 — завершён

- Ревизия 4 архитектуры согласована ChatGPT и утверждена владельцем; PR #1 объединён в `main` (merge commit `b31fd4c156`).
- ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.

## Этап 1: объединённые PR

- **PR #2** (`feat/step-1-monorepo-skeleton`, merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`) — T-101, T-109.
- **PR #3** (`feat/step-1-postgres-drizzle`, merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`) — T-102; атомарность rollback исправлена (`cc564d9`).
- **PR #4** (`feat/step-1-owner-auth`, merge commit `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`) — T-103; замечания ревью исправлены (`2faf8e8`).
- **PR #5** (`feat/step-1-health-layout`, merge commit `781a6d0f7e81f15d9578c38368efa53923dc3d6f`) — T-104; таймаут health-check исправлен (`32a00be`).
- **PR #6** (`feat/step-1-github-actions-ci`, merge commit `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`) — T-105: CI GitHub Actions.
- **PR #7** (`feat/step-1-docker-compose`, merge commit `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`) — T-106: Docker Compose (`migrate`, `web`, `worker`, `postgres:18`, `minio`), Dockerfile'ы, порты на `127.0.0.1`, MinIO из официального архива исходников, job `docker-smoke`.
- **PR #8** (`feat/step-1-testing-infrastructure`, merge commit `fe3baead2cc0621e28ad3805c638fc85a0b235ba`) — T-107: разделение unit/integration/E2E, Playwright 1.66.0, jobs `unit`/`integration`/`e2e`; после ревью — documentation-only синхронизация (`c67e7a9`). CI run 49917346522 — все 6 jobs успешны.

## Что сделано в T-108 (ветка `feat/step-1-worker-quality-infrastructure`)

### 1. Качество кода и конвенции коммитов

- **ESLint 9.39.5** (корневой devDependency): flat config `eslint.config.mjs` на весь монорепозиторий (`apps/web`, `apps/worker`, `packages/*`, TS/JS и конфигурационные файлы). `eslint-config-next` 16.5.2 (`core-web-vitals` + `typescript`, совместим с Next.js 16.5.2 и TypeScript 6.0.3; внутри — `typescript-eslint` ^8.56.0), `typescript-eslint` 8.76.0 (peer `typescript >=4.8.4 <6.1.0` — TS 6.0.3 подходит, предупреждений о версии нет), `globals` 16.4.0, `eslint-config-prettier` 10.2.0 последним (отключает конфликтующие с Prettier правила). Запуск через ESLint CLI: `pnpm lint`, `pnpm lint:fix`. `settings.next.rootDir = "apps/web"` убирает предупреждение `Pages directory cannot be found` при запуске из корня. Игнорируются генераты: `node_modules`, `.next`, `dist`, `coverage`, `playwright-report`, `test-results`, `blob-report`, `packages/db/drizzle`, `next-env.d.ts`, `*.tsbuildinfo` и др.
- **Prettier 3.10.3**: `.prettierrc.json` (`printWidth: 100`, `tabWidth: 2`, `semi`, `doubleQuote`, `trailingComma: "all"`, `arrowParens: "always"`, `endOfLine: "lf"`), `.prettierignore` (генераты, lockfile, `packages/db/drizzle`, `node_modules`, `.next`, `dist`, `coverage`, отчёты Playwright, `.env*`). Скрипты `pnpm format`, `pnpm format:check`; существующие исходники и документация отформатированы.
- **Conventional Commits**: `commitlint.config.mjs` (`@commitlint/config-conventional`; типы `feat`, `fix`, `docs`, `test`, `ci`, `build`, `refactor`, `perf`, `chore`, `revert`, `style`; `header-max-length: 100`, `subject-empty: never`), `@commitlint/cli` 21.3.0, `@commitlint/config-conventional` 21.3.0, Husky 9.1.7 (`prepare: "husky"`, хук `.husky/commit-msg` → `pnpm exec commitlint --edit "$1"`). В `Dockerfile` задано `HUSKY=0`.

### 2. Миграция `0012_job_runs_monitor_jobs`

- Новые ENUM: `job_type` (`source_monitor`, `change_detect`, `impact_analyze`, `backup`, `export`, `link_check`, `promo_expiry`, `other`), `job_run_status` (`running`, `ok`, `error`, `skipped`).
- Таблица `job_runs`: `id uuidv7 PK`, `job_type NOT NULL`, `monitor_job_id` (FK → `monitor_jobs` `ON DELETE SET NULL`), `queue_job_id text NULL`, `started_at NOT NULL`, `finished_at NULL`, `status NOT NULL DEFAULT 'running'`, `stats jsonb NOT NULL DEFAULT '{}'`, `error text NULL`, `created_at NOT NULL`; индексы `(job_type, started_at DESC)`, `(monitor_job_id, started_at DESC)`, `(status)`.
- Минимальная таблица `monitor_jobs`: `id uuidv7 PK`, `source_id` (FK → `sources` `ON DELETE CASCADE`), `schedule_cron`, `is_enabled DEFAULT true`, `config jsonb DEFAULT '{}'`, `last_run_id` (FK → `job_runs` `ON DELETE SET NULL`), `last_run_at`, `next_run_at`, `created_at`/`updated_at`, `UNIQUE (source_id, schedule_cron)`. Планировщик и адаптеры источников не добавлялись (T-701).
- Down-миграция `packages/db/drizzle/down/0012_job_runs_monitor_jobs.down.sql` (снятие FK, удаление таблиц и типов); журнал и снапшот Drizzle обновлены; `db:check` и проверка дрейфа (`generate`) — без изменений.
- DB-тесты: 60 (было 57) — обновлены счётчики таблиц (62) и миграций (13), rollback-сценарии для `0012`/`0011`/`0010`, новые проверки `job_runs`/`monitor_jobs` (значения по умолчанию, ENUM, `UNIQUE`, каскады и `SET NULL`, индексы).

### 3. Воркер: pg-boss 12.42.2, журнал `job_runs`, graceful shutdown

- Зависимости `apps/worker`: `pg-boss@12.42.2` (точный пин; `pnpm-lock.yaml`), `drizzle-orm@0.45.4`, `@stalcraft/db`, `@stalcraft/shared` (workspace), dev: `vitest@5.1.2`, `@types/node@26.6.12`.
- `src/config.ts` — валидация окружения: `DATABASE_URL` (обязателен), `WORKER_SMOKE_JOB` (`true`/`false`, по умолчанию `false`), `WORKER_PG_BOSS_SCHEMA` (по умолчанию `pgboss`, валидация идентификатора), `WORKER_CONCURRENCY` (1..10, по умолчанию 1), `WORKER_SHUTDOWN_TIMEOUT_MS` (1000..60000, по умолчанию 10 000).
- `src/logger.ts` — структурированные JSON-логи (`service: "stalcraft-worker"`), `src/errors.ts` — очистка сообщений об ошибках (удаление строк подключения, паролей, Bearer/Basic-токенов, секретных query-параметров, обрезка до 500 символов).
- `src/queues.ts` — очередь `worker_smoke` с явной политикой (`retryLimit: 3`, `retryDelay: 2`, `retryBackoff: true`, `retryDelayMax: 60`, `expireInSeconds: 60`, `deleteAfterSeconds: 7 дней`), `batchSize: 1`, `localConcurrency` = `WORKER_CONCURRENCY`.
- `src/job-runs.ts`, `src/run-job.ts` — на каждую попытку pg-boss: строка `running` с реальным `queue_job_id`, затем `ok`/`error` с `finished_at`, безопасными `stats` (`smoke`, `source`, `attempt`, `durationMs`) и очищенным `error`; ошибка пробрасывается в pg-boss для ретраев; повторная доставка создаёт новую строку с тем же `queue_job_id` и не портит историю.
- `src/worker-smoke.ts` — тестовое задание `worker_smoke` (валидация payload; `job_type: "other"`; ставится в очередь только при `WORKER_SMOKE_JOB=true` при старте воркера; игровую активность не имитирует).
- `src/worker.ts` — один долгоживущий экземпляр `PgBoss` в схеме `pgboss` (`max: 5`, `schedule: false`), регистрация обработчика, события `pgboss_error`/`pgboss_warning` (только безопасное сообщение и `dataKeys`), идемпотентный `start()`, `stop()` с мемоизацией (нет двойного shutdown), `boss.stop({ graceful: true, timeout, close: true })`, закрытие пула БД.
- `src/index.ts` — загрузка `.env`, конфигурация, обработка `SIGTERM`/`SIGINT`, события `startup`, `shutdown`, `shutdown_completed`, `job_started`, `job_completed`, `job_failed`, `startup_failed`, `shutdown_failed`; `process.exit()` не вызывается до завершения async shutdown; фатальная ошибка старта/конфигурации → `process.exitCode = 1`.

### 4. Dockerfile и Docker Compose

- `Dockerfile`: `ENV HUSKY=0` на базовом этапе; новый stage `worker-deps` (только production-зависимости `--filter @stalcraft/worker...`: `pg-boss`, `drizzle-orm`, `@stalcraft/db`, `@stalcraft/shared`); stage `worker` на `node:26.15.0-bookworm-slim`, `NODE_ENV=production`, `USER node`, `CMD ["node", "apps/worker/src/index.ts"]`.
- `compose.yaml`: worker получает `DATABASE_URL` и `WORKER_SMOKE_JOB` (по умолчанию `false`), зависит от `postgres` (`service_healthy`) и `migrate` (`service_completed_successfully`); зависимости web, volumes и порты на `127.0.0.1` не ослаблены; новых сервисов нет.
- `.env.example`: добавлена `WORKER_SMOKE_JOB=false` с пояснением.

### 5. CI GitHub Actions

- Сохранены все jobs T-107: `typecheck-build`, `unit`, `migrate-check`, `integration`, `e2e`, `docker-smoke`.
- Добавлены jobs: **`lint`** (`pnpm lint`), **`format-check`** (`pnpm format:check`), **`commitlint`** (только для `pull_request`: `fetch-depth: 0`, проверка всех коммитов PR от base SHA до head SHA через `commitlint --from ... --to ... --verbose`).
- `docker-smoke`: `WORKER_SMOKE_JOB=true`; проверка существования `job_runs` после `migrate`; проверка завершения `worker_smoke` (строка `job_runs` `ok`/`other`/`error IS NULL`/`finished_at IS NOT NULL`/`stats->>'smoke' = true`, `queue_job_id` = `pgboss.job.id` в состоянии `completed`, отсутствие таблиц pg-boss в `public`, worker продолжает работать, логи `smoke_job_enqueued`/`job_started`/`job_completed` с тем же `queueJobId`); после рестарта — сохранность строки `job_runs`, новый успешный smoke-запуск, отсутствие «осиротевших» строк; остановка `docker compose stop -t 30 worker` — код выхода `0`, логи `shutdown`/`shutdown_completed` без `shutdown_failed`; прежние проверки PostgreSQL/MinIO/web и persistence сохранены.

### 6. Тесты

- Unit (без PostgreSQL): **44** = 24 core + 10 web + 10 worker (`apps/worker/tests/unit`: очистка ошибок, конфигурация, логгер/нормализация `stats`/payload `worker_smoke`).
- Integration (PostgreSQL 18.7): **96** = 60 db + 12 core + 18 web + 6 worker (`apps/worker/tests/integration`: guard `TEST_DATABASE_URL` `*_test`, создание/успех/ошибка `job_runs`, ID pg-boss, ретраи с историей попыток, graceful shutdown с активным заданием, отказ старта при недоступной БД).
- E2E (Playwright 1.66.0 + Chromium): **6** тестов / 8 сценариев (без изменений; подготовка БД применяет 13 миграций).
- Все тесты T-107 сохранены и не ослаблены.

## Фактически выполненные проверки T-108

Окружение: Windows, Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), Playwright **1.66.0** + Chromium headless shell 160, Docker-демон локально отсутствует.

| Проверка                | Команда                                                                    | Результат                                                                                                                                                                              |
| ----------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Установка зависимостей  | `pnpm install --frozen-lockfile`                                           | ✅ lockfile актуален; `prepare` (husky) отрабатывает корректно                                                                                                                         |
| ESLint                  | `pnpm lint`                                                                | ✅ 0 ошибок и предупреждений по всему монорепозиторию                                                                                                                                  |
| Prettier                | `pnpm format:check`                                                        | ✅ все файлы соответствуют стилю                                                                                                                                                       |
| Commitlint / Husky      | `pnpm exec commitlint --from main --to HEAD`; проверка `commit-msg` хука   | ✅ корректные сообщения проходят, некорректные отклоняются                                                                                                                             |
| Typecheck               | `pnpm typecheck`                                                           | ✅ все пакеты, включая `apps/worker` и его тесты                                                                                                                                       |
| Build                   | `pnpm build`                                                               | ✅ production-сборка Next.js                                                                                                                                                           |
| `db:check` / drift      | `pnpm db:check`, `pnpm --filter @stalcraft/db generate`                    | ✅ `Everything's fine`; дрейфа нет (`No schema changes`)                                                                                                                               |
| Миграция 0012           | `pnpm db:migrate`, DB-тесты отката                                         | ✅ применена (13 миграций); down-SQL и rollback проверены интеграционными тестами                                                                                                      |
| Unit без БД             | `pnpm test:unit`                                                           | ✅ **44/44** (24 core + 10 web + 10 worker)                                                                                                                                            |
| Integration             | `pnpm test:integration`                                                    | ✅ **96/96** (60 db + 12 core + 18 web + 6 worker) на PostgreSQL 18.7                                                                                                                  |
| E2E                     | `pnpm test:e2e`                                                            | ✅ **6/6** тестов (8 сценариев), Chromium                                                                                                                                              |
| Worker smoke (локально) | `WORKER_SMOKE_JOB=true pnpm --filter @stalcraft/worker start`              | ✅ `startup` → `smoke_job_enqueued` → `job_started` → `job_completed`; в `job_runs` строка `ok` с `queue_job_id`, совпадающим с `completed` в `pgboss.job`; `pgboss` — отдельная схема |
| Prod-install воркера    | `pnpm install --frozen-lockfile --prod --filter @stalcraft/worker...`      | ✅ 28 пакетов, включая `pg-boss@12.42.2`, `drizzle-orm@0.45.4`, `@stalcraft/db`, `@stalcraft/shared`                                                                                   |
| Compose / YAML          | `docker compose -f compose.yaml config --quiet`, `actionlint`, `yaml-lint` | ✅ без замечаний; shell-блоки workflow проверены `bash -n`                                                                                                                             |
| `main` не изменялся     | GitHub API                                                                 | ✅ head `main` = `fe3baead2cc0621e28ad3805c638fc85a0b235ba` (merge PR #8)                                                                                                              |
| GitHub Actions (PR #9)  | CI run (уточняется после запуска)                                          | ⏳ ожидается завершение всех jobs, включая `lint`, `format-check`, `commitlint` и обновлённый `docker-smoke`                                                                           |

### Ограничения и что не проверено локально

- **Docker-демона локально нет:** сборка образа `worker`, работа `docker-smoke` (сквозной `worker_smoke` в Compose, сохранность `job_runs` после рестарта, `docker compose stop` с кодом выхода `0`) проверяются в CI job `docker-smoke`. Локально проверены prod-only установка зависимостей воркера, реальный запуск воркера с pg-boss на PostgreSQL 18.7 и graceful shutdown интеграционными тестами.
- **Планировщик и адаптеры источников не реализованы** — сознательно вне объёма T-108 (T-701): в очереди зарегистрировано только тестовое задание `worker_smoke`, включаемое флагом `WORKER_SMOKE_JOB=true`.
- **Игровых модулей нет** — воркер не выполняет игровых задач и не создаёт игровых данных.

## Запланированные (ещё не выполненные) задачи

- Этап 1 завершён по объёму задач T-101…T-109; следующая задача — **T-701** (планировщик pg-boss и адаптеры источников) после ревью и merge PR #9.
- Таблицы, отложенные до соответствующих этапов: `media_assets`, `marker_media`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`.
- Будущие проверки БД T-307/T-608; бэкапы/restore (T-802).

## Открытые вопросы (требуют решения владельца)

1. Утвердить ADR-0034 (параметры Argon2id, TTL сессии 7 суток, CSRF TTL 12 ч, лимиты 5/20 за 15 минут, обязательный `AUTH_SECRET`, таблица `auth_login_attempts`).
2. Подтвердить состав фракций и их привязку к сторонам по проверенным источникам.
3. Определить хостинг приложения.
4. Утвердить политику использования скриншотов и источников карт.
5. Утвердить приоритет наполнения контентом после этапа 2.
6. Подтвердить выбор PostgreSQL 18 против PostgreSQL 19.
7. Решить вопрос технической защиты `main` (ADR-0029, T-904).
8. Отдельным решением утвердить или отклонить оставшиеся `proposed` ADR: ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012.
9. Утвердить подход к MinIO (сборка из официального архива исходников закреплённого релиза).

## Риски

| Риск                                           | Влияние | Митигация                                                                                                                                                                   |
| ---------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Устаревание данных после патчей                | Высокое | Мониторинг источников, `needs_review`, ревизии + снимки гайдов, исторические ссылки на ревизии                                                                              |
| Недостоверные данные сообщества                | Высокое | Уровни источников, `DISPUTED`, запрет подтверждений без доказательств (триггер БД), ограничение `manual_owner_observation`                                                  |
| Блокировка/ограничение источников при парсинге | Среднее | Соблюдение robots.txt/лимитов, адаптеры с ретраями, ручной ввод                                                                                                             |
| Потеря пользовательского прогресса             | Высокое | Экспорт, бэкапы, restore-тесты, явные down-миграции и проверка отката тестами                                                                                               |
| Правовые ограничения по ассетам и картам       | Среднее | `map_sources` с лицензией/атрибуцией, собственные скриншоты                                                                                                                 |
| Сложность модели ревизий и снимков             | Среднее | Чёткие инварианты, immutability-тесты, триггеры БД                                                                                                                          |
| Компрометация пароля владельца / перебор       | Среднее | Argon2id (19 MiB, t=2), rate limit в PostgreSQL (5/email, 20/IP за 15 мин), нет публичной регистрации, generic-ошибки, доверенный IP только из настроенного proxy-заголовка |
| Кража сессии/CSRF                              | Среднее | Токен только в HttpOnly/Secure/SameSite=Lax cookie, в БД только SHA-256, срок 7 суток, отзыв при logout; CSRF HMAC + Origin/Host; `AUTH_SECRET` fail closed                 |
| Утечка внутренних данных через health-check    | Низкое  | Публичный `GET /api/health` возвращает только `{"status":"ok"}` или `{"status":"error"}` и `Cache-Control: no-store`, без деталей; в логах нейтральное событие              |
| Зависшие запросы/соединения при health-check   | Низкое  | Выделенный `pg.Client` с pg-native таймаутами и принудительным `end()` по дедлайну; общий пул не затрагивается                                                              |
| Утечка секретов через логи воркера             | Низкое  | Структурированные события без payload'ов; очистка `error` от строк подключения, паролей и токенов; в `pgboss_warning` только `dataKeys`                                     |
| Зависшие задания при остановке воркера         | Низкое  | `boss.stop({ graceful: true, timeout })`, ожидание активных заданий в пределах `WORKER_SHUTDOWN_TIMEOUT_MS`, идемпотентный shutdown, интеграционные тесты                   |
| Утечка секретов через CI/Docker/тесты          | Низкое  | В репозитории нет секретов; в тестах и Compose — только заглушки; `.env` в `.gitignore`/`.dockerignore`; `permissions: contents: read`                                      |
| Нестабильность E2E в CI                        | Среднее | `workers: 1`, последовательные тесты, `retries: 1`, ожидание готовности по `/api/health`, подготовка чистой БД перед каждым запуском, artifact с отчётом при падении        |
| Локальные учётные данные Compose               | Низкое  | В README/`.env.example` явно указано, что значения — только для локальной разработки и не для production                                                                    |
| MinIO: официальные образы/бинарники удалены    | Среднее | Сборка из официального архива исходников с закреплением commit и SHA-256; при необходимости замены — отдельное решение/ADR                                                  |
| Отсутствие технической защиты `main`           | Среднее | Организационный контроль; владелец может включить rulesets на платном плане                                                                                                 |

## Следующий шаг

ChatGPT проверяет PR T-108 (`feat/step-1-worker-quality-infrastructure` → `main`): ESLint/Prettier/commitlint + Husky, миграция `0012_job_runs_monitor_jobs`, воркер на pg-boss с журналом `job_runs` и graceful shutdown, Dockerfile/compose, CI jobs и тесты, документация. После ревью и merge — задача **T-701** (планировщик pg-boss и адаптеры источников).
