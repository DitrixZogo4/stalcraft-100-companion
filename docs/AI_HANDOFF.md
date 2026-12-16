# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-16 (этап 1 — CI GitHub Actions, T-105)
**Этап:** 1 — каркас проекта, приватный доступ и CI (T-101, T-109, T-102, T-103, T-104 объединены в `main`; T-105 — на ревью; T-106…T-108 впереди)
**Ветка:** `feat/step-1-github-actions-ci` (от `main` `781a6d0f7e81f15d9578c38368efa53923dc3d6f`)
**Pull Request:** [#6](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/6) — `feat/step-1-github-actions-ci` → `main` (открыт, ожидает ревью ChatGPT; не смержен)

## 1. Что выполнено

### 1.1. Workflow `.github/workflows/ci.yml` (T-105)

- **Триггеры:** `pull_request` в `main` и `push` в `main`. `permissions: contents: read`. `concurrency` с `cancel-in-progress: true` для одной ветки. Таймауты job'ов 20/20/30 минут.
- **Секреты:** в workflow и репозитории нет реальных секретов/паролей/токенов. PostgreSQL-сервисы эфемерные (только внутри job, порт localhost), доступ через `POSTGRES_HOST_AUTH_METHOD: trust`, строки подключения без пароля; `db:verify`/`db:migrate` логируют только redacted-target (без логина/пароля).
- **Job `typecheck-build`** (`ubuntu-latest`):
  1. `actions/checkout@v4`;
  2. `pnpm/action-setup@v4` с `version: 12.29.0`, `run_install: false`;
  3. `actions/setup-node@v4` с `node-version-file: .nvmrc` (26.15.0) и `cache: pnpm`;
  4. `pnpm install --frozen-lockfile`;
  5. проверка версий: Node.js `26.15.x` (`process.versions.node`), pnpm ровно `12.29.0`, Next.js ровно `16.5.2` (из `apps/web/node_modules/next/package.json`);
  6. `pnpm typecheck`;
  7. `pnpm build`.
- **Job `migrate-check`** (`ubuntu-latest`, PostgreSQL 18):
  - сервис-контейнер `postgres:18` с `POSTGRES_USER: postgres`, `POSTGRES_DB: stalcraft_migrate_test`, `POSTGRES_HOST_AUTH_METHOD: trust`, порт `5432:5432`, health-check `pg_isready -U postgres -d stalcraft_migrate_test` (`--health-interval 5s --health-timeout 5s --health-retries 12`);
  - `DATABASE_URL=postgresql://postgres@127.0.0.1:5432/stalcraft_migrate_test`;
  - шаг ожидания готовности и проверки версии: цикл (30 попыток × 2 с) с `pnpm db:verify`, проверка `"postgresMajor":18`;
  - `pnpm db:check`;
  - проверка дрейфа схемы: `pnpm --filter @stalcraft/db generate`, затем `git status --porcelain -- packages/db/drizzle` должен быть пуст (если `generate` создал/изменил файлы миграций — job падает);
  - `pnpm db:migrate` на чистой БД;
  - проверка применённых миграций: `pnpm db:verify` → `migrationsTableExists:true` и `appliedMigrations` равно числу записей `packages/db/drizzle/meta/_journal.json` (сейчас 12).
- **Job `tests`** (`ubuntu-latest`, PostgreSQL 18):
  - сервис-контейнер `postgres:18` (`POSTGRES_DB: stalcraft_test`, `trust`, health-check);
  - `DATABASE_URL` и `TEST_DATABASE_URL` = `postgresql://postgres@127.0.0.1:5432/stalcraft_test` (имя оканчивается на `_test` — требование guard'а отката и тестовых helpers);
  - шаг ожидания готовности/версии `postgresMajor:18`;
  - `pnpm test` — один запуск всех существующих наборов: `test:db` (57), `test:core` (11), `test:web` (18; production `next build` + `next start`). Дублирования нет: отдельные `test:db`/`test:core`/`test:web` в workflow не запускаются.
- **Lint — анализ объёма (фиктивная проверка не добавлялась):** в проекте нет ESLint/Prettier и скрипта `lint` (задача T-108). Для подключения нужно: ESLint 9 + `@eslint/js` + `typescript-eslint` (при необходимости правила Next/React), `eslint.config.*`, скрипт `pnpm lint` и отдельный шаг/job в workflow. До T-108 lint в CI отсутствует осознанно.
- **Unit-тесты — фактическое состояние:** отдельного unit-only набора/скрипта пока нет (задача T-107). В job `tests` запускается `pnpm test`; наборы включают unit-level проверки (Argon2id, CSRF, проверка сессий и др.) и интеграционные тесты на PostgreSQL 18. После T-107 сюда добавляется отдельный unit-job без дублирования существующих наборов.
- **Документация:** `README.md` (раздел «CI», таблица job'ов, локальный эквивалент CI, статус), `docs/TASKS.md` (T-104 → `done` с merge commit `781a6d0f7e81f15d9578c38368efa53923dc3d6f`; T-105 → `review`), `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `docs/ARCHITECTURE.md` (строка CI/CD приведена к фактическому workflow). Новых ADR нет.

## 2. Какие файлы созданы / изменены (PR #6)

| Файл | Действие | Назначение |
|---|---|---|
| `.github/workflows/ci.yml` | создан | CI: `typecheck-build`, `migrate-check` (PostgreSQL 18), `tests` (PostgreSQL 18) |
| `README.md` | изменён | Статус (PR #5 объединён, T-105 на ревью), раздел «CI», локальный эквивалент CI, ограничения lint/unit |
| `docs/TASKS.md` | изменён | T-104 → `done` (merge commit PR #5), T-105 → `review` (PR #6) |
| `docs/PROJECT_STATUS.md` | изменён | Статус T-105, описание workflow, таблица фактических проверок, оставшиеся задачи |
| `docs/AI_HANDOFF.md` | изменён | Этот документ |
| `docs/ARCHITECTURE.md` | изменён | Строка CI/CD соответствует фактическому workflow (lint — после T-108) |

Код приложения, зависимости, lockfile, миграции и тесты не изменялись. `main` напрямую не изменялся.

## 3. Какие решения приняты

- **Три независимых job'а** (`typecheck-build`, `migrate-check`, `tests`) — наглядный статус проверок, параллельное выполнение; каждый job делает `pnpm install --frozen-lockfile` (кэш pnpm через `actions/setup-node`).
- **PostgreSQL 18** — официальный образ `postgres:18`, health-check `pg_isready`, аутентификация `trust` только для эфемерного localhost-контейнера (без паролей/секретов); готовность и версия дополнительно проверяются через `pnpm db:verify` (`postgresMajor:18`).
- **migrate-check** проверяет: консистентность миграций (`db:check`), отсутствие дрейфа схемы (`drizzle-kit generate` + `git status`), применение на чистой БД (`db:migrate`) и соответствие `appliedMigrations` журналу; rollback/атомарность отката уже покрыты тестами `packages/db` (`test:db`), поэтому в migrate-check не дублируются.
- **Тесты** запускаются одним `pnpm test` (db → core → web) в job `tests`; отдельные наборы в workflow не дублируются. `test:web` сам выполняет production-сборку Next.js для `next start` (существующее поведение теста), поэтому `pnpm build` в `typecheck-build` проверяет сборку независимо от тестов.
- **Версии:** Node.js 26.15.x (`.nvmrc`), pnpm 12.29.0 (`packageManager`), Next.js 16.5.2 — проверяются явными assert-командами в job `typecheck-build`; PostgreSQL major 18 — в обоих PG-job'ах.
- **Lint и unit-only** не имитируются: lint — T-108 (описан объём настройки), unit-only набор — T-107 (существующие наборы уже запускаются в `pnpm test`).

## 4. Проверки: что реально выполнено

Окружение: Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, React **19.3.1**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), `@node-rs/argon2` 2.2.2, `zod` 4.6.7, Drizzle ORM 0.45.4, Drizzle Kit 0.31.11, драйвер `pg` 8.23.1, Vitest 5.1.2.

| Команда / проверка | Результат |
|---|---|
| `npx --yes yaml-lint .github/workflows/ci.yml` | ✅ «YAML Lint successful» |
| `actionlint 1.7.12` по `.github/workflows/ci.yml` | ✅ exit 0, замечаний нет |
| `pnpm install --frozen-lockfile` | ✅ lockfile актуален |
| Проверка версий (assert-команды как в workflow) | ✅ Node.js 26.15.0, pnpm 12.29.0, Next.js 16.5.2 |
| `pnpm typecheck` | ✅ exit 0, все пакеты |
| `pnpm build` | ✅ «Compiled successfully»; маршруты `/`, `/login`, `/api/auth/{login,logout,me}`, `/api/health`; `Proxy (Middleware)` |
| `pnpm db:check` | ✅ «Everything's fine» |
| `pnpm --filter @stalcraft/db generate` + diff `packages/db/drizzle` | ✅ «No schema changes, nothing to migrate», файлы не изменены |
| Симуляция `migrate-check` на чистой БД `stalcraft_migrate_test` (PostgreSQL 18.7) | ✅ `db:verify` → `postgresMajor:18`; `db:migrate` → `appliedMigrations:12`; `db:verify` → `migrationsTableExists:true`, `appliedMigrations:12` = 12 записей `_journal.json` |
| `TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/stalcraft_test pnpm test` | ✅ 57 db + 11 core + 18 web = **86/86** |
| `main` не изменялся напрямую | ✅ head `main` = `781a6d0f7e81f15d9578c38368efa53923dc3d6f` (merge PR #5); изменения T-105 — только в ветке `feat/step-1-github-actions-ci` |

> Сам workflow на GitHub Actions ещё не запускался (файл появляется в `main` только после merge PR #6; на PR #6 он запустится, если GitHub включит workflow из ветки PR — для `pull_request` workflow берётся из merge-коммита/ветки PR). Локально проверены YAML/actionlint и все шаги workflow на реальной PostgreSQL 18.7.

### Запланировано (не выполнено)

- T-106 (Docker Compose: web, worker, postgres, minio), T-107 (базовые unit/integration/smoke E2E тесты; затем unit-job в CI), T-108 (ESLint/Prettier + конвенции коммитов; затем lint-job в CI; pg-boss и `job_runs`).
- T-307/T-608 (будущие CHECK), отложенные таблицы (`media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`), бэкапы/restore (T-802).

## 5. Что осталось / открытые вопросы

1. PR #6 ожидает ревью ChatGPT; merge выполняет владелец. PR #5 объединён в `main` (`781a6d0f7e81f15d9578c38368efa53923dc3d6f`).
2. Отдельное решение владельца по ADR-0034 (статус `proposed`).
3. `main` технически не защищена (`protected: false`, ADR-0029) — решение владельца (T-904).
4. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.
5. Lint-job появится после T-108; unit-only job — после T-107.
6. PostgreSQL 18 против 19; хостинг; верификация источников; привязка фракций к сторонам; политика скриншотов/карт; `min_level`, Passkey и многократные награды вне v1.

## 6. Что требует проверки ChatGPT (ревью PR #6)

1. **Границы объёма:** только `.github/workflows/ci.yml` и документация; нет изменений кода приложения, зависимостей, lockfile, миграций, тестов; нет CI-секретов; `main` не изменялся; PR #6 не смержен.
2. **Триггеры и права:** `pull_request`/`push` в `main`, `permissions: contents: read`, `concurrency`; отсутствие лишних прав и секретов.
3. **Job `typecheck-build`:** Node.js 26.15.x из `.nvmrc`, pnpm 12.29.0, Next.js 16.5.2, `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm build`.
4. **Job `migrate-check`:** PostgreSQL 18 (`postgres:18`, health-check, `trust` для эфемерного контейнера), проверка готовности и `postgresMajor:18`, `db:check`, drift-проверка (`generate` + `git status`), чистая миграция, сверка `appliedMigrations` с `_journal.json`.
5. **Job `tests`:** PostgreSQL 18, `DATABASE_URL`/`TEST_DATABASE_URL` на `stalcraft_test` (суффикс `_test`), готовность/версия, один запуск `pnpm test` (57 db + 11 core + 18 web) без дублирования наборов.
6. **Lint/unit:** отсутствие фиктивного lint-джоба и корректное описание объёма настройки (ESLint/Prettier — T-108); отсутствие отдельного unit-only набора (T-107) и запуск существующих unit-level/интеграционных проверок в `pnpm test`.
7. **Документация:** `README.md` (раздел CI и локальный эквивалент), `docs/TASKS.md` (T-104 → `done` с merge commit PR #5 `781a6d0f…`, T-105 → `review`), `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `docs/ARCHITECTURE.md`; убраны устаревшие утверждения об открытом PR #5.
8. **Локальные проверки:** yaml-lint и actionlint 1.7.12 — без замечаний; `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm build`, `pnpm db:check`, drift-проверка, симуляция migrate-check на чистой PostgreSQL 18.7, `pnpm test` 86/86 — успешны.

## 7. Какой следующий шаг

1. ChatGPT проверяет PR #6; замечания (если есть) вносятся в ветку `feat/step-1-github-actions-ci`.
2. Владелец выполняет merge PR #6 в `main`.
3. Следующая задача этапа 1 — **T-106**: Docker Compose (web, worker, postgres, minio). Затем T-107 (unit/integration/smoke E2E + unit-job в CI) и T-108 (ESLint/Prettier + lint-job в CI, pg-boss и `job_runs`).
4. До merge PR #6 новые задачи не начинаются; `main` напрямую не изменяется.
