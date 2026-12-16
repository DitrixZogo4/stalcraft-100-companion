# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-16 (этап 1 — CI GitHub Actions, T-105)
**Текущий этап:** 1 — каркас проекта, приватный доступ и CI
**Ветка:** `feat/step-1-github-actions-ci` (от `main` `781a6d0f7e81f15d9578c38368efa53923dc3d6f`) → PR [#6](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/6) в `main` (открыт, ожидает ревью ChatGPT; не смержен)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 — `accepted`; PR #1 объединён (`b31fd4c156`), PR #2 объединён (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), PR #3 объединён (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`), PR #4 объединён (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`), PR #5 объединён (`781a6d0f7e81f15d9578c38368efa53923dc3d6f`). ADR-0034 остаётся `proposed` до отдельного решения владельца.

## Сводка

| Направление | Статус | Комментарий |
|---|---|---|
| Проектная документация | ✅ Готово (ревизия 4 утверждена) | README + 10 документов в `docs/`; этап 0 завершён; ADR-0034 предложен |
| Архитектура | ✅ Утверждена (ревизия 4) | Модульный монолит Next.js 16 + PostgreSQL 18 + воркер на pg-boss |
| Модель данных | ✅ Утверждена (ревизия 4) + дополнение T-103 | 60 таблиц: 59 из T-102 + операционная `auth_login_attempts` (ADR-0034) |
| Система достоверности источников | ✅ Спроектирована и утверждена | Уровни S0–S4, статусы claim, seed `manual_owner_observation`; ограничения БД реализованы в T-102 |
| План автообновления | ✅ Спроектирован и утверждён | Мониторинг → дифф → impact → ревью → новая версия гайда; `job_runs` (T-108/этап 7) |
| План тестирования и бэкапов | ✅ Спроектированы и утверждены | Unit/contract/integration/data-quality/immutability/E2E/restore |
| Каркас монорепозитория (T-101) | ✅ Готово (PR #2 объединён) | `apps/web`, `apps/worker`, `packages/*`, pnpm workspace + lockfile, строгий TS |
| Совместимость тулинга (T-109) | ✅ Подтверждена фактически (PR #2 объединён) | Node 26.15.0, pnpm 12.29.0, Next.js 16.5.2, React 19.3.1, TypeScript 6.0.3 |
| PostgreSQL 18 + Drizzle + схема БД (T-102) | ✅ Готово (PR #3 объединён) | 59 таблиц + 11 миграций, seed, интеграционные тесты БД; атомарность rollback исправлена |
| Приватная аутентификация владельца (T-103) | ✅ Готово (PR #4 объединён) | Argon2id, серверные сессии, cookie HttpOnly/Secure/SameSite=Lax, CSRF (HMAC), rate limit в PostgreSQL, доверенный IP из настроенного proxy-заголовка, `/login`, `proxy.ts` (узкий matcher), `/api/auth/{login,logout,me}`, CLI bootstrap |
| `/api/health`, базовый layout, заглушка (T-104) | ✅ Готово (PR #5 объединён) | Публичный `GET /api/health` (`checkDatabaseHealth()`: выделенный `pg.Client` с pg-native таймаутами и принудительным закрытием), 200/503, `Cache-Control: no-store`, без утечек и зависших запросов; базовый layout; защищённая главная с заглушкой и logout/CSRF |
| CI GitHub Actions (T-105) | 🟡 Выполнено, на ревью (PR #6) | `.github/workflows/ci.yml`: `typecheck-build` (Node 26.15.x / pnpm 12.29.0 / Next 16.5.2, typecheck, build), `migrate-check` (PostgreSQL 18: готовность/версия, `db:check`, drift-проверка, чистая миграция, сверка с журналом), `tests` (PostgreSQL 18: `pnpm test` — 57 db + 11 core + 18 web); без секретов; lint не добавлен (T-108), unit-only набор — T-107 |
| Код игровых модулей | ⛔ Не начат | Только каркас и заглушки; игровых данных нет |
| Docker, pg-boss, линтер | ⛔ Не начаты | Задачи T-106…T-108 — следующие в этапе 1 |
| GitHub-инфраструктура | ✅ Настроена | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager |
| Техническая защита `main` | ⚠️ Отсутствует | API: `protected: false`; действует организационный контроль (ADR-0029) |

## Этап 0 — завершён

- Ревизия 4 архитектуры согласована ChatGPT и утверждена владельцем; PR #1 объединён в `main` (merge commit `b31fd4c156`).
- ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.

## Этап 1: объединённые PR

- **PR #2** (`feat/step-1-monorepo-skeleton`, merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`) — T-101 (каркас монорепозитория) и T-109 (проверка тулинга).
- **PR #3** (`feat/step-1-postgres-drizzle`, merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`) — T-102: PostgreSQL 18 + Drizzle, 59 таблиц, 11 миграций + down-миграции, seed `manual_owner_observation`, интеграционные тесты; атомарность `rollbackMigrations()` исправлена (коммит `cc564d9`).
- **PR #4** (`feat/step-1-owner-auth`, merge commit `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`) — T-103: приватная аутентификация владельца (Argon2id, серверные сессии, CSRF, rate limit в PostgreSQL, `/login`, `proxy.ts`, CLI bootstrap, миграция `0011_auth_rate_limits`); замечания ревью исправлены (коммит `2faf8e8`: доверенный IP только из `AUTH_TRUSTED_PROXY_IP_HEADER`, узкий matcher Proxy).
- **PR #5** (`feat/step-1-health-layout`, merge commit `781a6d0f7e81f15d9578c38368efa53923dc3d6f`) — T-104: публичный `GET /api/health`, базовый layout, защищённая главная-заглушка, тесты health/layout; замечание ревью по таймауту health-check исправлено (коммит `32a00be`: `checkDatabaseHealth()` на выделенном `pg.Client` с `connectionTimeoutMillis` / `statement_timeout` / `query_timeout` и принудительным `client.end()`).

## Что сделано в T-105 (PR #6)

1. **Workflow `.github/workflows/ci.yml`** (новый файл):
   - триггеры: `pull_request` в `main` и `push` в `main`; `permissions: contents: read`; `concurrency` с отменой устаревших запусков одной ветки; таймауты job'ов; секреты не используются.
   - **Job `typecheck-build`** (ubuntu-latest): checkout → `pnpm/action-setup@v4` (pnpm 12.29.0) → `actions/setup-node@v4` (`node-version-file: .nvmrc` = 26.15.0, `cache: pnpm`) → `pnpm install --frozen-lockfile` → проверка версий (Node.js 26.15.x, pnpm 12.29.0, Next.js 16.5.2) → `pnpm typecheck` → `pnpm build`.
   - **Job `migrate-check`** (PostgreSQL 18): сервис-контейнер `postgres:18` (`POSTGRES_HOST_AUTH_METHOD: trust`, эфемерная БД `stalcraft_migrate_test`, health-check `pg_isready`); ожидание готовности и проверка `"postgresMajor":18` через `pnpm db:verify`; `pnpm db:check`; проверка дрейфа схемы (`pnpm --filter @stalcraft/db generate` не должен менять `packages/db/drizzle` — проверка `git status --porcelain`); `pnpm db:migrate` на чистой БД; проверка `migrationsTableExists:true` и совпадения `appliedMigrations` с числом записей `_journal.json`.
   - **Job `tests`** (PostgreSQL 18): сервис-контейнер `postgres:18` (`trust`, БД `stalcraft_test`, health-check); ожидание готовности и проверка `postgresMajor:18`; `pnpm test` — последовательно `test:db` (57), `test:core` (11), `test:web` (18, production `next build` + `next start`). Переменные `DATABASE_URL` и `TEST_DATABASE_URL` указывают на `stalcraft_test` (имя оканчивается на `_test`, требуется guard'ом отката).
   - Секреты/пароли в workflow и репозиторий не добавлялись: PostgreSQL-сервис эфемерный и доступен только через localhost с `trust`; строки подключения не содержат паролей; `db:verify`/`db:migrate` логируют только redacted-target.
2. **Lint — анализ объёма (не добавлен фиктивно):** в проекте пока нет ESLint/Prettier и скрипта `lint` (задача T-108). Для подключения потребуется: ESLint 9 + `@eslint/js` + `typescript-eslint` (и правила Next/React), конфигурация `eslint.config.*`, скрипт `pnpm lint`, отдельный шаг/job в workflow; до этого lint-проверка в CI отсутствует осознанно.
3. **Unit-тесты — фактическое состояние:** отдельного unit-only набора/скрипта пока нет (задача T-107). В CI job `tests` запускается `pnpm test`; входящие в него наборы содержат unit-level проверки (Argon2id, CSRF, разбор сессий и т. п.) и интеграционные тесты на реальной PostgreSQL 18. Дублирования проверок нет: `pnpm test` запускается один раз (не вместе с отдельными `test:db`/`test:core`/`test:web`).
4. **Документация:** обновлены `README.md` (раздел «CI», локальный эквивалент, статус), `docs/TASKS.md` (T-104 → `done` с merge commit PR #5 `781a6d0f…`, T-105 → `review`), `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `docs/ARCHITECTURE.md` (строка CI/CD приведена к фактическому workflow). Новых ADR не потребовалось.

## Фактически выполненные проверки T-105

Окружение: Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, React **19.3.1**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), `@node-rs/argon2` 2.2.2, `zod` 4.6.7, Drizzle ORM 0.45.4, Drizzle Kit 0.31.11, драйвер `pg` 8.23.1, Vitest 5.1.2.

| Проверка | Команда | Результат |
|---|---|---|
| Синтаксис YAML workflow | `npx --yes yaml-lint .github/workflows/ci.yml` | ✅ «YAML Lint successful» |
| Линт GitHub Actions workflow | `actionlint 1.7.12` (Windows binary) по `.github/workflows/ci.yml` | ✅ exit 0, замечаний нет |
| Установка зависимостей | `pnpm install --frozen-lockfile` | ✅ lockfile актуален |
| Проверка версий (как в CI) | Node.js / pnpm / Next.js assertions | ✅ Node.js 26.15.0, pnpm 12.29.0, Next.js 16.5.2 |
| Typecheck | `pnpm typecheck` | ✅ exit 0, все пакеты |
| Production-сборка | `pnpm build` | ✅ «Compiled successfully»; маршруты `/`, `/login`, `/api/auth/{login,logout,me}`, `/api/health`; `Proxy` |
| Консистентность миграций | `pnpm db:check` | ✅ «Everything's fine» |
| Дрейф схемы/миграций | `pnpm --filter @stalcraft/db generate` + diff `packages/db/drizzle` | ✅ «No schema changes, nothing to migrate», изменений файлов нет |
| Симуляция `migrate-check` на чистой БД | чистая БД `stalcraft_migrate_test` (локальная PostgreSQL 18.7): `pnpm db:verify` → `postgresMajor: 18`; `pnpm db:migrate` → `appliedMigrations: 12`; `pnpm db:verify` → `migrationsTableExists: true`, `appliedMigrations: 12` = 12 записей `_journal.json` | ✅ |
| Интеграционные тесты (как в CI) | `TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/stalcraft_test pnpm test` | ✅ 57 db + 11 core + 18 web = **86/86** |
| `main` не изменялся напрямую | GitHub API `commits/main` | ✅ head `781a6d0f7e81f15d9578c38368efa53923dc3d6f` (merge PR #5) |

> Примечание: сам запуск workflow на GitHub Actions станет доступен после открытия PR #6 (workflow в `main` ещё не присутствует); локально проверены YAML/actionlint и все шаги, выполняемые workflow, на реальной PostgreSQL 18.7.

## Запланированные (ещё не выполненные) задачи

- Этап 1: T-106 (Docker Compose: web, worker, postgres, minio), T-107 (базовые unit/integration/smoke E2E тесты; после него — отдельный unit-job в CI), T-108 (ESLint/Prettier + конвенции коммитов; после него — lint-job в CI; pg-boss и `job_runs`).
- Таблицы, отложенные до соответствующих этапов: `media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`.
- Будущие проверки БД T-307/T-608; бэкапы/restore (T-802).
- Отдельное решение владельца по ADR-0034 (статус `proposed`).

## Открытые вопросы (требуют решения владельца)

1. Утвердить ADR-0034 (параметры Argon2id, TTL сессии 7 суток, CSRF TTL 12 ч, лимиты 5/20 за 15 минут, обязательный `AUTH_SECRET`, таблица `auth_login_attempts`).
2. Подтвердить состав фракций и их привязку к сторонам по проверенным источникам.
3. Определить хостинг приложения.
4. Утвердить политику использования скриншотов и источников карт.
5. Утвердить приоритет наполнения контентом после этапа 2.
6. Подтвердить выбор PostgreSQL 18 против PostgreSQL 19.
7. Решить вопрос технической защиты `main` (ADR-0029, T-904).
8. Отдельным решением утвердить или отклонить оставшиеся `proposed` ADR: ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012.

## Риски

| Риск | Влияние | Митигация |
|---|---|---|
| Устаревание данных после патчей | Высокое | Мониторинг источников, `needs_review`, ревизии + снимки гайдов, исторические ссылки на ревизии |
| Недостоверные данные сообщества | Высокое | Уровни источников, `DISPUTED`, запрет подтверждений без доказательств (триггер БД), ограничение `manual_owner_observation` |
| Блокировка/ограничение источников при парсинге | Среднее | Соблюдение robots.txt/лимитов, адаптеры с ретраями, ручной ввод |
| Потеря пользовательского прогресса | Высокое | Экспорт, бэкапы, restore-тесты, явные down-миграции и проверка отката тестами |
| Правовые ограничения по ассетам и картам | Среднее | `map_sources` с лицензией/атрибуцией, собственные скриншоты |
| Сложность модели ревизий и снимков | Среднее | Чёткие инварианты, immutability-тесты, триггеры БД |
| Компрометация пароля владельца / перебор | Среднее | Argon2id (19 MiB, t=2), rate limit в PostgreSQL (5/email, 20/IP за 15 мин), нет публичной регистрации, generic-ошибки, доверенный IP только из настроенного proxy-заголовка |
| Кража сессии/CSRF | Среднее | Токен только в HttpOnly/Secure/SameSite=Lax cookie, в БД только SHA-256, срок 7 суток, отзыв при logout; CSRF HMAC + Origin/Host; `AUTH_SECRET` fail closed |
| Утечка внутренних данных через health-check | Низкое | Публичный `GET /api/health` возвращает только `{status:"ok"|"error"}` и `Cache-Control: no-store`, без деталей БД/ошибок/версий; в логах нейтральное событие |
| Зависшие запросы/соединения при health-check | Низкое | Выделенный `pg.Client` с `connectionTimeoutMillis`, серверным `statement_timeout`, `query_timeout` и принудительным `end()` по дедлайну; общий пул не затрагивается; проверено тестом с зависшим fake PostgreSQL |
| Утечка секретов через CI | Низкое | В workflow нет секретов; PostgreSQL-сервис эфемерный с `trust` только для localhost; в логах нет строк подключения с паролями; `permissions: contents: read` |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |
| Совместимость TS 6.0.3 / Node 26 / Next 16.5 | ✅ Снят | Проверено фактически в T-109: `next dev`, `next build`, `typecheck` успешны; TS 7 не требуется |
| Расползание объёма (12 крупных модулей) | Среднее | Этапность, MVP одного владельца, критерии выхода, `FEATURE_MATRIX.md` |

## Следующий шаг

ChatGPT проверяет PR #6 (T-105: `.github/workflows/ci.yml`, проверки typecheck/build/migrate-check/tests на PostgreSQL 18, документация CI). После ревью и merge PR #6 — следующая задача этапа 1: T-106 (Docker Compose: web, worker, postgres, minio), затем T-107 и T-108 (после которых в CI добавляются unit-job и lint-job).
