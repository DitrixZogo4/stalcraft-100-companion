# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-16 (этап 1 — PostgreSQL 18 + Drizzle, первая схема БД, миграции и интеграционные тесты)
**Текущий этап:** 1 — каркас проекта, приватный доступ и CI
**Ветка:** `feat/step-1-postgres-drizzle` → PR [#3](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/3) в `main` (открыт, ожидает ревью ChatGPT; не смержен)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`; PR #1 объединён в `main` (merge commit `b31fd4c156`). PR #2 объединён в `main` (merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`).

## Сводка

| Направление | Статус | Комментарий |
|---|---|---|
| Проектная документация | ✅ Готово (ревизия 4 утверждена) | README + 10 документов в `docs/`; этап 0 завершён |
| Архитектура | ✅ Утверждена (ревизия 4) | Модульный монолит Next.js 16 + PostgreSQL 18 + воркер на pg-boss |
| Модель данных | ✅ Утверждена (ревизия 4) | Реализована в миграциях T-102 (59 таблиц) |
| Система достоверности источников | ✅ Спроектирована и утверждена | Уровни S0–S4, статусы claim, seed `manual_owner_observation`; ограничения БД реализованы в T-102 |
| План автообновления | ✅ Спроектирован и утверждён | Мониторинг → дифф → impact → ревью → новая версия гайда; `job_runs` (T-108/этап 7) |
| План тестирования и бэкапов | ✅ Спроектированы и утверждены | Unit/contract/integration/data-quality/immutability/E2E/restore |
| Каркас монорепозитория (T-101) | ✅ Готово (PR #2 объединён) | `apps/web`, `apps/worker`, `packages/*`, pnpm workspace + lockfile, строгий TS |
| Совместимость тулинга (T-109) | ✅ Подтверждена фактически (PR #2 объединён) | Node 26.15.0, pnpm 12.29.0, Next.js 16.5.2, React 19.3.1, TypeScript 6.0.3 |
| PostgreSQL 18 + Drizzle + схема БД (T-102) | 🟡 Выполнено, на ревью (PR #3) | 59 таблиц, 11 миграций + down-миграции, seed `manual_owner_observation`, 57 интеграционных тестов на PostgreSQL 18.7; исправлено замечание ревью по атомарности rollback |
| Код игровых модулей | ⛔ Не начат | Только каркас и заглушки; игровых данных нет |
| Аутентификация, `/api/health`, CI, Docker, pg-boss | ⛔ Не начаты | Задачи T-103…T-108 — следующие в этапе 1 |
| GitHub-инфраструктура | ✅ Настроена | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager |
| Техническая защита `main` | ⚠️ Отсутствует | API: `protected: false`; действует организационный контроль (ADR-0029) |

## Этап 0 — завершён

- Ревизия 4 архитектуры согласована ChatGPT и утверждена владельцем; PR #1 объединён в `main` (merge commit `b31fd4c156`).
- ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 оставлены в `proposed` до отдельного решения владельца.
- `TASKS.md`: T-014 и T-015 → `done`, этап 0 отмечен завершённым; добавлены будущие проверки БД T-307 (`choice_consequence_revisions`: матрица `consequence_type` ↔ целевая ревизия → CHECK + integration-тесты) и T-608 (`reward_items`: двустороннее соответствие `reward_type` ↔ `item_revision_id` → CHECK + integration-тесты). В этапе 1 они не реализуются.
- `ROADMAP.md`, `PROJECT_STATUS.md`, `AI_HANDOFF.md`, `README.md` синхронизированы с фактом утверждения и merge PR #1.

## Этап 1, PR #2 — объединён в `main`

PR #2 (`feat/step-1-monorepo-skeleton`) содержал T-101 (каркас монорепозитория) и T-109 (проверка тулинга) и три раунда точечных исправлений по ревью ChatGPT (`.gitignore` для `.env*`, `engines.node >= 26.15.0 <27`, согласование политики Node.js 26.15.x в README/ARCHITECTURE/DECISIONS, фактическая фиксация совместимости в ADR-0014). Объединён владельцем: **merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`**. T-101 и T-109 в `TASKS.md` переведены в `done`.

## Что сделано в T-102 (PR #3)

1. **Синхронизация статусов (Part A).** T-101 и T-109 → `done` с указанием merge commit PR #2 `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`; T-102 → `review` (реализовано в ветке `feat/step-1-postgres-drizzle`, PR #3). Обновлены `docs/PROJECT_STATUS.md`, `docs/ROADMAP.md`, `docs/AI_HANDOFF.md`, `README.md`, `docs/TASKS.md`, `docs/ARCHITECTURE.md` (актуальный статус ревизии 4 и подтверждённая совместимость T-109).
2. **PostgreSQL 18 + Drizzle (Part B).**
   - Зависимости `packages/db`: `drizzle-orm@0.45.4` (адаптер `drizzle-orm/node-postgres`), `pg@8.23.1`, dev: `drizzle-kit@0.31.11`, `@types/pg@8.23.1`, `@types/node@26.6.12`, `tsx@4.23.16`, `vitest@5.1.2`.
   - `packages/db/src/client.ts`: `DATABASE_URL`, `createDbClient`, `checkConnection`, `assertPostgres18` (major 18), `redactDatabaseUrl` (в логах только `postgresql://host:port/db`, без логина/пароля/параметров), `loadLocalEnv` (корневой `.env`), обработчик ошибок пула без секретов.
   - Скрипты: `packages/db/src/scripts/verify-connection.ts`, `migrate.ts`, `rollback.ts`; логика миграций/отката вынесена в `packages/db/src/migrations.ts`.
   - Корневые команды: `pnpm db:verify`, `pnpm db:generate`, `pnpm db:check`, `pnpm db:migrate`, `pnpm db:rollback`, `pnpm test:db`.
   - `.env.example` (только безопасные плейсхолдеры `change-me`), `.env` локально и в Git не попадает. UI не подключается к PostgreSQL напрямую — только через `@stalcraft/db`.
3. **Схема и миграции строго по `docs/DATA_MODEL.md` (Part C).**
   - 59 таблиц, у каждой `id uuid PRIMARY KEY DEFAULT uuidv7()`, составных PK нет. Все 13 таблиц ревизий — `source_id NOT NULL REFERENCES sources(id) ON DELETE RESTRICT`.
   - 11 логических миграций `0000…0010` + `drizzle/down/*.down.sql`; `drizzle/meta/_journal.json` (11 записей) и снимок Drizzle (`meta/0000_snapshot.json`).
   - `0009_integrity_checks_triggers`: CHECK-ограничения (включая точный SQL CHECK `guide_version_items` и `checklist_items`, `claims_exactly_one_subject_chk`, `reward_type`/`item_revision_id`, `num_nonnulls(target_*) <= 1`, regex-проверки, `position >= 0`, `revision_no >= 1`); триггеры неизменяемости 13 таблиц ревизий (запрет UPDATE содержимого/происхождения и DELETE, разрешено переключение `is_current`); append-only для `source_snapshots`, `claim_sources`, `claim_history`, `guide_version_items`, `reward_campaign_revocations`, дочерних таблиц ревизии кампании; неизменяемость `guide_versions`; защита seed-источника; статусная машина `claimed`/`used`/`missed`/`skipped`; отложенная (DEFERRABLE) проверка доказательности `claims` (нельзя `confidence <> 'unconfirmed'` без `claim_sources`; `verified_official`/`verified_multi` запрещены при подтверждении только `manual_owner_observation`).
   - `0010_seed_manual_owner_observation`: единственная запись-семя — `sources` с `code='manual_owner_observation'`, `title='Ручное наблюдение владельца'`, `url='manual://owner-observation'`, `source_type='owner_observation'`, `tier=3`, `license_note='Внутреннее наблюдение владельца; не является официальным подтверждением'`, `fetch_config='{"manual": true}'`, `is_active=true`. Других игровых записей нет.
   - T-307 и T-608 (будущие CHECK) не добавлялись; таблицы будущих этапов (`media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`) не создавались.
4. **Интеграционные тесты на реальном PostgreSQL 18.7 (Part D).**
   - `packages/db/tests/migrations.test.ts` (13 тестов) и `packages/db/tests/integrity.test.ts` (44 теста) — всего **57 тестов, все пройдены**.
   - Покрыто: чистое применение миграций; идемпотентность повторного запуска; частичный откат (`--steps 2`) и полный откат с повторным применением; 59 таблиц и одиночный `uuid` PK `id`; 27 ENUM; `source_id NOT NULL` + `ON DELETE RESTRICT` на всех 13 таблицах ревизий; поля seed и отсутствие других данных; CHECK `guide_version_items` P1–P7 и N1–N13; CHECK `checklist_items` (валидные/невалидные комбинации, частичные уникальные индексы); составной FK `claim_sources(snapshot_id, source_id)` (снимок чужого источника → `23503`); составные FK `(campaign_revision_id, campaign_id)` в `account_reward_claims` и `character_reward_claims` (ревизия кампании B в историю кампании A → `23503`); `character_choices` (чужие ревизия узла/вариант/ревизия варианта/прохождение → `23503`, исторический текст сохраняется); исторические ссылки `step_reward_revisions.item_revision_id`, `choice_consequence_revisions.target_*_revision_id`, `reward_items.item_revision_id`; неизменяемость ревизий и `guide_version_items`; доказательность `claims`; статусная машина наград; защита seed; неизменяемость опубликованных `guide_versions` и дочерних таблиц кампаний.
   - Откат: Drizzle Kit не является системой автоматического отката, поэтому явно реализованы `.down.sql` для каждой миграции и `rollbackMigrations()`. Каждый шаг выполняется на **одном выделенном соединении** (`client.pool.connect()`): `BEGIN` → down-SQL → `DELETE` строки из `drizzle.__drizzle_migrations` → `COMMIT` только через `connection.query()`; при ошибке — `ROLLBACK` на том же соединении, соединение всегда освобождается в `finally`. Применённые записи журнала, не сопоставленные с `_journal.json` по `created_at`, отклоняются (не игнорируются молча). Защита: откат разрешён только для БД с именем `*_test`, иначе требуется `ALLOW_DB_ROLLBACK=confirm`. Документация — `packages/db/README.md`.

## Фактически выполненные проверки T-102

Окружение: Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, **PostgreSQL 18.7** (локальный кластер на `127.0.0.1:55432`, БД `stalcraft_test`; сервер БД в репозиторий не входит), Drizzle ORM **0.45.4**, Drizzle Kit **0.31.11**, драйвер `pg` **8.23.1**, `tsx` 4.23.16, Vitest 5.1.2.

| Проверка | Команда | Результат |
|---|---|---|
| Typecheck `@stalcraft/db` (включая тесты) | `pnpm --filter @stalcraft/db typecheck` | ✅ exit 0 |
| Проверка подключения | `pnpm db:verify` | ✅ `connection_ok`, `serverVersion: "18.7"`, `postgresMajor: 18` |
| Применение миграций на чистой БД | `DATABASE_URL=…/stalcraft_test pnpm db:migrate` | ✅ `appliedMigrations: 11`; 59 таблиц |
| Повторный запуск миграций | `pnpm db:migrate` (повторно) | ✅ `appliedMigrations: 11`, схема не изменилась |
| Частичный откат | `pnpm db:rollback --steps 2` | ✅ откатаны `0010_seed_manual_owner_observation`, `0009_integrity_checks_triggers`; `remainingApplied: 9`; повторный `migrate` → 11 |
| Полный откат | `pnpm db:rollback` | ✅ откатаны все 11 миграций (`remainingApplied: 0`), в `public` нет таблиц/ENUM, расширение `citext` удалено; повторный `migrate` → 11 |
| Консистентность миграций | `pnpm db:check` | ✅ «Everything's fine» |
| Дрейф схемы | `pnpm --filter @stalcraft/db generate` | ✅ «No schema changes, nothing to migrate» |
| Интеграционные тесты | `pnpm test:db` (`vitest run`) | ✅ 2 файла, **57/57 тестов пройдены** (migrations 13, integrity 44) |
| Typecheck всего воркспейса | `pnpm typecheck` | ✅ exit 0, все пакеты (включая `@stalcraft/db`) |
| Production-сборка web | `pnpm build` | ✅ «Compiled successfully» |
| `main` не изменялся напрямую | GitHub API `commits/main` | ✅ head `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050` (merge PR #2) |

## Запланированные (ещё не выполненные) задачи

- Этап 1: T-103 приватный доступ (email + пароль, Argon2id, сессии); T-104 `/api/health`, layout; T-105 CI (включая integration-тесты на PostgreSQL 18 и migrate-check); T-106 Docker Compose; T-107 базовые unit/integration/smoke E2E тесты; T-108 линтер/форматтер + pg-boss и `job_runs`.
- Таблицы, отложенные до соответствующих этапов: `media_assets`, `marker_media` (карта), `monitor_jobs`, `job_runs`, `review_items` (T-108/этап 7), `audit_log`, `backup_runs`, `export_jobs` (этап 8).
- Будущие проверки БД (не реализуются в этапе 1): T-307 (`choice_consequence_revisions.consequence_type` ↔ целевая ревизия), T-608 (`reward_items.reward_type` ↔ `item_revision_id`).
- Бэкапы/restore (`backup-verify`) — T-802.

## Открытые вопросы (требуют решения владельца)

1. Подтвердить состав фракций и их привязку к сторонам по проверенным источникам.
2. Определить хостинг приложения.
3. Утвердить политику использования скриншотов и источников карт.
4. Утвердить приоритет наполнения контентом после этапа 2.
5. Подтвердить выбор PostgreSQL 18 против PostgreSQL 19 (T-102 проверена на 18.7).
6. Решить вопрос технической защиты `main` (апгрейд GitHub-плана или организационный контроль, ADR-0029, T-904).
7. Утвердить отказ от Passkey и `min_level` в v1.
8. Отдельным решением утвердить или отклонить оставшиеся `proposed` ADR: ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012.

## Риски

| Риск | Влияние | Митигация |
|---|---|---|
| Устаревание данных после патчей | Высокое | Мониторинг источников, `needs_review`, ревизии + снимки гайдов, исторические ссылки на ревизии |
| Недостоверные данные сообщества | Высокое | Уровни источников, `DISPUTED`, запрет подтверждений без доказательств (триггер БД), ограничение `manual_owner_observation` |
| Блокировка/ограничение источников при парсинге | Среднее | Соблюдение robots.txt/лимитов, адаптеры с ретраями, ручной ввод |
| Потеря пользовательского прогресса | Высокое | Экспорт, бэкапы, restore-тесты, явные down-миграции и проверка отката тестами |
| Правовые ограничения по ассетам и картам | Среднее | `map_sources` с лицензией/атрибуцией, собственные скриншоты |
| Сложность модели ревизий и снимков | Среднее | Чёткие инварианты, immutability-тесты, триггеры БД (реализованы в T-102) |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |
| Совместимость TS 6.0.3 / Node 26 / Next 16.5 | ✅ Снят | Проверено фактически в T-109: `next dev`, `next build`, `typecheck` успешны; TS 7 не требуется |
| Расползание объёма (12 крупных модулей) | Среднее | Этапность, MVP одного владельца, критерии выхода, `FEATURE_MATRIX.md` |

## Следующий шаг

ChatGPT проверяет PR #3 (T-102: PostgreSQL 18 + Drizzle, схема, миграции, seed, интеграционные тесты, синхронизация документации). После ревью и merge PR #3 — следующая задача этапа 1: T-103 (приватный доступ одного владельца: email + пароль, Argon2id, сессии), затем T-104…T-108.
