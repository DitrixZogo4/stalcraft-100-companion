# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-16 (этап 1 — PostgreSQL 18 + Drizzle, первая схема БД, миграции и интеграционные тесты, T-102)
**Этап:** 1 — каркас проекта, приватный доступ и CI (T-101 и T-109 объединены в `main`; T-102 — на ревью; T-103…T-108 впереди)
**Ветка:** `feat/step-1-postgres-drizzle` (от `main` `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`)
**Pull Request:** [#3](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/3) — `feat/step-1-postgres-drizzle` → `main` (открыт, ожидает повторного ревью ChatGPT; не смержен). Устранено блокирующее замечание ревью по атомарности `rollbackMigrations()` (отдельный коммит в этой же ветке).

## 1. Что выполнено

### 1.1. Синхронизация статусов (Part A)

- `docs/TASKS.md`: **T-101** и **T-109** → `done` с указанием, что PR #2 объединён в `main` (merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`); **T-102** → `review` (реализовано в ветке `feat/step-1-postgres-drizzle`, PR #3, ожидает ревью ChatGPT).
- `docs/PROJECT_STATUS.md`, `docs/ROADMAP.md`, `docs/AI_HANDOFF.md`, `README.md` обновлены под фактическое состояние этапа 1 (PR #2 смержен, T-102 на ревью, команды БД, версии).
- `docs/ARCHITECTURE.md`: заголовок статуса приведён к факту (ревизия 4 утверждена, PR #1 объединён, идёт этап 1) и устаревшая фраза о неподтверждённой совместимости TS 6.0.3 / Node 26 / Next.js 16.5 заменена на фактическую (подтверждено T-109).

### 1.2. PostgreSQL 18 + Drizzle (Part B)

- `packages/db` (`@stalcraft/db`, ESM, экспорт исходников): `drizzle-orm@0.45.4` (адаптер `drizzle-orm/node-postgres`), драйвер `pg@8.23.1`; dev: `drizzle-kit@0.31.11`, `@types/pg@8.23.1`, `@types/node@26.6.12`, `tsx@4.23.16`, `vitest@5.1.2`. `pnpm-workspace.yaml`: `allowBuilds: esbuild: true` (требование pnpm 12 для postinstall esbuild).
- `packages/db/src/client.ts`: `loadLocalEnv()` (корневой `.env`), `getDatabaseUrl()` (проверка наличия и схемы `postgres://`/`postgresql://`), `redactDatabaseUrl()` (в логах только `postgresql://host:port/db` — без логина, пароля и query-параметров), `createDbClient()` (`pg.Pool`, Drizzle с полной схемой; обработчик ошибок пула логирует только код), `closeDbClient()`, `checkConnection()`, `assertPostgres18()` (major 18). Строка подключения и пароль никогда не логируются.
- `packages/db/src/migrations.ts`: `applyMigrations()` (Drizzle `migrate`), `countAppliedMigrations()`, `assertRollbackAllowed()`, `rollbackMigrations()`; скрипты `src/scripts/{verify-connection,migrate,rollback}.ts`.
- Корневые команды (`package.json`): `db:verify`, `db:generate`, `db:check`, `db:migrate`, `db:rollback`, `test:db`; внутри пакета — `generate`, `check`, `migrate`, `rollback`, `verify`, `test`, `typecheck`.
- `.env.example` (в Git): только плейсхолдеры `postgresql://postgres:change-me@localhost:5432/stalcraft` и `.../stalcraft_test`. Локальный `.env` (реальные параметры подключения к локальному кластеру) в Git не добавлялся (`.gitignore`).
- UI и другие пакеты к PostgreSQL напрямую не подключаются — только через `@stalcraft/db`.
- `packages/db/README.md`: описание пакета, экспортов, окружения, команд, миграций, стратегии отката, покрытия тестов и отложенных таблиц.

### 1.3. Первая схема и миграции строго по `docs/DATA_MODEL.md` (Part C)

- **59 таблиц**; у каждой `id uuid PRIMARY KEY DEFAULT uuidv7()`, составных PK нет (проверено тестом по `pg_constraint`/`pg_type`). 27 ENUM-типов.
- Все **13 таблиц ревизий** (`faction_revisions`, `item_revisions`, `quest_revisions`, `quest_step_revisions`, `quest_edge_revisions`, `step_condition_revisions`, `step_reward_revisions`, `dialogue_node_revisions`, `dialogue_option_revisions`, `choice_consequence_revisions`, `map_marker_revisions`, `collectible_revisions`, `reward_campaign_revisions`) имеют `source_id uuid NOT NULL REFERENCES sources(id) ON DELETE RESTRICT`, шаблон ревизий из §5.0 (включая `revision_no >= 1`, `confidence`, `verified_at/by`, `change_summary`, `change_event_id`, `created_by`, `is_current`, `created_at`, `UNIQUE(entity_id, revision_no)`, частичный уникальный индекс `is_current = true`).
- `claims`: 12 типизированных FK-колонок на конкретные ревизии (`ON DELETE RESTRICT`) + `CHECK num_nonnulls(...) = 1`; индексы по каждой FK-колонке и `(confidence)`.
- `claim_sources`: составной FK `(snapshot_id, source_id) → source_snapshots(id, source_id) ON DELETE RESTRICT` (MATCH SIMPLE), индекс `(claim_id, source_id)`, несколько доказательств одного источника допускаются.
- `guide_version_items`: точный SQL CHECK из §6 (7 ветвей; для не-`note` — соответствующий FK NOT NULL, прочие FK NULL и **`note IS NULL`**; для `note` — все FK NULL и `note IS NOT NULL`).
- `checklist_items`: точный SQL CHECK из §9 (5 ветвей) + 5 частичных уникальных индексов.
- Кампании наград: `reward_campaign_revisions` с `UNIQUE(id, campaign_id)`; `account_reward_claims` и `character_reward_claims` с составным FK `(campaign_revision_id, campaign_id) → reward_campaign_revisions(id, campaign_id) ON DELETE RESTRICT`; дочерние таблицы (`promo_codes`, `reward_items`, `reward_rules`, `reward_region_rules`) привязаны к `campaign_revision_id`; `reward_campaign_revocations` append-only; колонки `status` в ревизии нет.
- Исторические ссылки: `step_reward_revisions.item_revision_id`, `choice_consequence_revisions.target_quest_revision_id`/`target_step_revision_id`/`target_item_revision_id`, `reward_items.item_revision_id`, `character_choices.dialogue_node_revision_id`/`dialogue_option_revision_id` (+ составные FK принадлежности узлу/варианту/прохождению).
- Триггеры (`0009_integrity_checks_triggers.sql`): неизменяемость содержимого и происхождения 13 таблиц ревизий (запрет UPDATE и DELETE; допускается только переключение `is_current`); append-only для `source_snapshots`, `claim_sources`, `claim_history`, `guide_version_items`, `reward_campaign_revocations`, `promo_codes`, `reward_items`, `reward_rules`, `reward_region_rules`; неизменяемость `guide_versions` (запрет изменения `content_snapshot`, `content_hash`, `game_version_id`, `version_no` и др.; для `published` — только смена статуса на `needs_review`/`outdated`/`archived` и запрет DELETE); защита seed-источника `manual_owner_observation` от удаления/деактивации/смены защищённых полей; статусная машина получений (`claimed`/`used`/`missed`/`skipped`, допустимые переходы `skipped→claimed`, `claimed→used`, `claimed→missed`, `skipped→missed`, запрет остальных, неизменяемость идентичности); отложенные `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` для доказательности `claims` (`confidence <> 'unconfirmed'` требует ≥1 `claim_sources`; `verified_official`/`verified_multi` запрещены при подтверждении только `manual_owner_observation`).
- Seed `0010_seed_manual_owner_observation.sql`: `code='manual_owner_observation'`, `title='Ручное наблюдение владельца'`, `url='manual://owner-observation'`, `source_type='owner_observation'`, `tier=3`, `license_note='Внутреннее наблюдение владельца; не является официальным подтверждением'`, `fetch_config='{"manual": true}'::jsonb`, `is_active=true`. Других игровых записей в миграциях нет.
- T-307/T-608 (будущие CHECK) **не добавлялись**; таблицы будущих этапов (`media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`) **не создавались** (T-108/этап 5/7/8).

Миграции (`packages/db/drizzle/`, журнал `meta/_journal.json` на 11 записей, снимок `meta/0000_snapshot.json`):

| Тег | Содержимое |
|---|---|
| `0000_extensions_and_enums` | `citext`, 27 ENUM |
| `0001_core_base` | accounts, sessions, app_settings, sources, source_snapshots, game_versions, change_events |
| `0002_content_entities` | factions…choice_consequence_revisions (20 таблиц) |
| `0003_map_collectibles` | map_sources, map_layers, map_markers, collectibles, collectible_revisions, map_marker_revisions |
| `0004_reward_campaigns` | reward_campaigns, reward_campaign_revisions, reward_campaign_revocations, promo_codes, reward_items, reward_rules, reward_region_rules, account_reward_claims |
| `0005_guides` | guides, guide_versions, guide_version_items |
| `0006_characters_progress` | characters, character_factions, playthroughs, character_quest_status, character_step_progress, character_choices, character_markers, character_collectibles, checklists, checklist_items |
| `0007_character_rewards` | character_event_participations, character_reward_claims |
| `0008_claims_evidence` | claims, claim_sources, claim_history |
| `0009_integrity_checks_triggers` | CHECK + триггеры/функции |
| `0010_seed_manual_owner_observation` | seed-источник |

Обратные миграции: `packages/db/drizzle/down/<tag>.down.sql` для всех 11 тегов (порядок удаления таблиц учитывает FK; `0000` удаляет ENUM и расширение; `0010` временно отключает защитный триггер seed на время отката).

### 1.4. Откат миграций

Drizzle Kit не является системой автоматического отката — down-миграции поддерживаются явно. `rollbackMigrations()` читает журнал и `drizzle.__drizzle_migrations` и проверяет сопоставление записей: каждая применённая запись обязана соответствовать ровно одной записи журнала по `created_at = journalEntry.when`; неизвестные/несопоставленные/дублирующиеся записи — ошибка (откат не выполняется, ничего не игнорируется молча). Для каждого откатываемого тега берётся **одно выделенное соединение** через `client.pool.connect()`, и на нём выполняются `BEGIN` → `.down.sql` → `DELETE FROM drizzle.__drizzle_migrations WHERE created_at = $1` → `COMMIT` только через `connection.query()` (без `pool.query()` внутри транзакции). При любой ошибке выполняется `ROLLBACK` на том же соединении; соединение всегда освобождается в `finally`. `assertRollbackAllowed()` разрешает откат только для БД с именем `*_test`; для остальных требуется явный `ALLOW_DB_ROLLBACK=confirm`. После отката `pnpm db:migrate` применяет миграции заново. Проверено тестами: `--steps 2` + re-apply; полный откат (0 таблиц/ENUM, `citext` удалён) + re-apply; повторный `migrate` идемпотентен; атомарность шага и освобождение соединений.

### 1.5. Интеграционные тесты на реальном PostgreSQL 18 (Part D)

`packages/db/tests/helpers.ts`, `migrations.test.ts` (13 тестов), `integrity.test.ts` (44 теста) — **57/57 пройдены** на PostgreSQL **18.7**. Тесты работают только с `TEST_DATABASE_URL`, имя БД обязано заканчиваться на `_test`; перед прогоном удаляются схемы `public`, `drizzle` и расширение `citext`, затем миграции применяются заново.

Покрытие: чистое применение миграций; идемпотентность повторного запуска; частичный и полный откат + повторное применение; атомарность отката и работа с соединениями (один выделенный коннект на шаг, искусственная ошибка в down-SQL, ошибка после `DELETE` из журнала, отсутствие `idle in transaction`, освобождение соединения при пуле `max: 1`, отказ при несопоставленной записи журнала); 59 таблиц с одиночным `uuid` PK `id`; 27 ENUM; `source_id NOT NULL` и `ON DELETE RESTRICT` у всех 13 ревизий; seed `manual_owner_observation` (все поля) и отсутствие других записей; CHECK `guide_version_items` P1–P7 и N1–N13 (N13 → `23503`); CHECK `checklist_items` (валидные/невалидные комбинации + частичные уникальные индексы); `claim_sources` с чужим снимком → `23503`, несколько доказательств одного источника разрешены; `claims` (ровно одна привязка; `confidence` выше `unconfirmed` без доказательств → `23514`; транзакция claim+evidence+confidence проходит; `verified_*` только с `manual_owner_observation` → `23514`); ревизия кампании B в истории кампании A (account и character) → `23503`; UNIQUE(account/character, campaign); статусная машина; неизменяемость `promo_codes`/`reward_items`; `reward_items`/`reward_region_rules`/`reward_campaign_revisions` CHECK; `character_choices` — чужие ревизия узла/вариант/ревизия варианта/прохождение → `23503`, исторический текст сохраняется после новых ревизий; исторические ссылки на старые ревизии предмета в `step_reward_revisions` и `choice_consequence_revisions` (включая `num_nonnulls(target_*) <= 1`); неизменяемость ревизий (UPDATE содержимого/`source_id` и DELETE → `23514`, переключение `is_current` разрешено); `guide_versions` (published без `published_at` → `23514`, заморозка контента, запрет DELETE published, переход `published → needs_review`); `guide_version_items` неизменяемы; защита seed-источника.

### 1.6. Исправление по ревью PR #3: атомарность rollback

**Замечание ChatGPT (блокирующее):** в `rollbackMigrations()` (`packages/db/src/migrations.ts`) `BEGIN`, down-SQL, `DELETE` из `drizzle.__drizzle_migrations` и `COMMIT` выполнялись отдельными вызовами `client.pool.query()`; `pg.Pool.query()` не гарантирует одно и то же соединение, поэтому транзакция не была атомарной.

**Исправлено:**
- для каждого шага отката соединение получается через `const connection = await client.pool.connect()`; `BEGIN`, down-SQL, `DELETE ... WHERE created_at = $1` и `COMMIT` выполняются только через `connection.query()` (внутри транзакции `pool.query()` не используется);
- при любой ошибке выполняется `ROLLBACK` на том же соединении (ошибка rollback не маскирует исходную), соединение всегда освобождается в `finally` через `connection.release()`;
- проверка сопоставления журнала: дубли `when` в `_journal.json` и применённые записи без пары в журнале (по `created_at`) и дубли применённых записей приводят к ошибке до выполнения каких-либо изменений — молчаливого игнорирования нет;
- защита от отката не-`_test` БД (`assertRollbackAllowed`) сохранена без изменений;
- добавлена опция `migrationsFolder` (для инъекции ошибок в тестах) и необязательный наблюдательный хук `onBeforeCommit(connection, entry)` (вызывается на выделенном соединении внутри открытой транзакции перед `COMMIT`; в продакшене не используется).

**Новые обязательные тесты (реальный PostgreSQL 18.7, `tests/migrations.test.ts`):**
1. успешный шаг отката выполняется на одном соединении и в одной транзакции: `pg_backend_pid()` в down-SQL и в хуке совпадает, незакоммиченные изменения (удаление seed, удаление строки журнала) видны на этом соединении и не видны на другом; после `COMMIT` объекты и запись журнала удалены;
2. искусственная ошибка внутри down-SQL (после `DISABLE TRIGGER`, `DELETE` seed и `DROP TABLE checklist_items`) приводит к `ROLLBACK`: схема, данные, состояние триггера и журнал не изменились;
3. ошибка после `DELETE` из журнала (хук бросает исключение) откатывает и down-SQL, и удаление записи журнала — доказывает, что `DELETE` входит в ту же транзакцию;
4. после ошибки в пуле нет соединений `idle in transaction`; при пуле `max: 1` соединение гарантированно освобождено и пул пригоден для следующего запроса;
5. применённая запись журнала с неизвестным `created_at` приводит к отказу отката без каких-либо изменений схемы/журнала.

После исправления повторно выполнены `pnpm typecheck`, `pnpm build`, `pnpm db:check`, `pnpm test:db` — все успешны (57/57 тестов).

## 2. Какие файлы созданы / изменены (PR #3)

| Файл | Действие | Назначение |
|---|---|---|
| `package.json` | изменён | Корневые скрипты `db:verify`, `db:generate`, `db:check`, `db:migrate`, `db:rollback`, `test:db` |
| `pnpm-workspace.yaml` | изменён | `allowBuilds: esbuild: true` (pnpm 12) |
| `pnpm-lock.yaml` | изменён | Зависимости `@stalcraft/db` (drizzle-orm, pg, drizzle-kit, tsx, vitest, @types/pg, @types/node) |
| `.env.example` | создан | Шаблон `DATABASE_URL` и `TEST_DATABASE_URL` (только плейсхолдеры) |
| `packages/db/package.json`, `tsconfig.json`, `vitest.config.ts`, `drizzle.config.ts` | изменены/созданы | Пакет `@stalcraft/db`, экспорты `./client`, `./schema`, скрипты, конфигурация Drizzle Kit и Vitest |
| `packages/db/src/index.ts`, `client.ts`, `migrations.ts` | созданы/изменён | Клиент БД, редактирование URL, проверка PG 18, применение/откат миграций (атомарный шаг отката на выделенном соединении, проверка сопоставления журнала) |
| `packages/db/src/scripts/{verify-connection,migrate,rollback}.ts` | созданы | CLI-скрипты (`tsx`) с JSON-логами без секретов |
| `packages/db/src/schema/{enums,core,content,map,rewards,guides,characters,reward_claims,claims,index}.ts` | созданы | Drizzle-схема: ENUM и 59 таблиц |
| `packages/db/drizzle/0000…0010_*.sql`, `drizzle/down/*.down.sql`, `drizzle/meta/{_journal.json,0000_snapshot.json}` | созданы | 11 прямых и 11 обратных миграций, журнал и снимок Drizzle |
| `packages/db/tests/{helpers,migrations.test,integrity.test}.ts` | созданы | Интеграционные тесты на реальном PostgreSQL 18 (57 тестов, включая атомарность отката и освобождение соединений) |
| `packages/db/README.md` | создан | Документация пакета, миграций, отката, тестов |
| `README.md`, `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `docs/ROADMAP.md`, `docs/TASKS.md`, `docs/ARCHITECTURE.md` | изменены | Синхронизация статусов (Part A), команды БД, фактические версии и результаты проверок |

Секреты, `.env`, игровые данные, выдуманные факты, `job_runs`, pg-boss, CI, Docker, аутентификация и `/api/health` в PR #3 отсутствуют. `main` напрямую не изменялся.

## 3. Какие решения приняты

- **Драйвер и адаптер:** `pg` (node-postgres) + `drizzle-orm/node-postgres`; миграции применяются `drizzle-orm/node-postgres/migrator`; Drizzle Kit используется для `generate`/`check`.
- **UUID v7:** `id uuid PRIMARY KEY DEFAULT uuidv7()` — встроенная функция PostgreSQL 18; PK у всех таблиц одиночный.
- **`citext`:** подключён как расширение (`CREATE EXTENSION IF NOT EXISTS "citext"`) и описан в Drizzle через `customType` (в `drizzle-orm/pg-core` готового `citext` нет).
- **CHECK-ограничения и триггеры** вынесены в отдельную ревьюируемую миграцию `0009` (поверх сгенерированного Drizzle baseline `0000…0008`), чтобы схема-снимок Drizzle оставалась чистой, а `drizzle-kit generate` сообщал «No schema changes».
- **Разбиение baseline на логические блоки:** сгенерированный `drizzle-kit` baseline разделён скриптом на 9 файлов по доменным блокам; FK и индексы отнесены к файлу своей таблицы; `_journal.json` содержит 11 записей с монотонными `when`; down-миграции генерировались с учётом зависимостей FK.
- **Доказательность `claims`:** реализована отложенным constraint trigger (`DEFERRABLE INITIALLY DEFERRED`), чтобы можно было создать claim, добавить `claim_sources` и поднять `confidence` в одной транзакции; нарушение отклоняется при фиксации транзакции.
- **Защита отката:** по умолчанию откат разрешён только для БД `*_test`; `ALLOW_DB_ROLLBACK=confirm` — осознанный ручной откат. Это защищает рабочую/пользовательскую БД от случайного разрушения.
- **Отложенные таблицы:** `media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs` не входят в перечень T-102 и будут добавлены задачами соответствующих этапов (T-108 и далее).
- **Локальная проверка:** использован локальный кластер PostgreSQL 18.7 (портативные Windows-бинарники, `127.0.0.1:55432`, БД `stalcraft` и `stalcraft_test`); сервер БД, `.env` и тестовые данные в репозиторий не входят.

## 4. Проверки: что реально выполнено

Окружение: Node.js **v26.15.0** (портативная сборка), pnpm **12.29.0**, TypeScript **6.0.3**, **PostgreSQL 18.7** (локальный кластер `127.0.0.1:55432`), Drizzle ORM **0.45.4**, Drizzle Kit **0.31.11**, драйвер `pg` **8.23.1**, `@types/pg` 8.23.1, `tsx` 4.23.16, Vitest 5.1.2.

| Команда | Результат |
|---|---|
| `pnpm --filter @stalcraft/db typecheck` | ✅ exit 0 (включая тесты) |
| `pnpm db:verify` | ✅ `{"event":"connection_ok","database":"stalcraft","serverVersion":"18.7","postgresMajor":18,...}` |
| `DATABASE_URL=…/stalcraft_test pnpm db:migrate` (чистая БД) | ✅ `appliedMigrations: 11` |
| `pnpm db:migrate` (повторно) | ✅ `appliedMigrations: 11`, 59 таблиц, seed не задублирован |
| `pnpm db:rollback --steps 2` | ✅ `rolledBack: ["0010_seed_manual_owner_observation","0009_integrity_checks_triggers"]`, `remainingApplied: 9`; затем `migrate` → 11 |
| `pnpm db:rollback` (полный) | ✅ все 11 миграций откатаны, `remainingApplied: 0`, 0 таблиц в `public`, 0 ENUM, `citext` удалён; затем `migrate` → 11 |
| `pnpm db:check` | ✅ «Everything's fine» |
| `pnpm --filter @stalcraft/db generate` | ✅ «No schema changes, nothing to migrate» |
| `pnpm test:db` | ✅ 2 файла, **57/57 тестов пройдены** (migrations 13, integrity 44) — повторно после исправления rollback |
| `pnpm typecheck` (корень) | ✅ exit 0, все пакеты (повторно после исправления rollback) |
| `pnpm build` (корень, `next build`) | ✅ «Compiled successfully» (повторно после исправления rollback) |
| `pnpm db:check` (повторно после исправления rollback) | ✅ «Everything's fine» |
| `main` не изменялся напрямую | ✅ head `main` = `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050` (merge PR #2); изменения T-102 — только в ветке `feat/step-1-postgres-drizzle` |

### Запланировано (не выполнено)

- Остальные задачи этапа 1: T-103 (приватный доступ email + пароль, Argon2id, сессии), T-104 (`/api/health`, layout), T-105 (CI GitHub Actions, включая PostgreSQL 18 и migrate-check), T-106 (Docker Compose), T-107 (базовые unit/integration/smoke E2E тесты), T-108 (линтер/форматтер, pg-boss + `job_runs`).
- T-307 и T-608 (будущие CHECK, в этапе 1 не реализуются); таблицы будущих этапов (см. §1.3); бэкапы/restore (T-802).

## 5. Что осталось / открытые вопросы

1. PR #3 ожидает ревью ChatGPT; merge выполняет владелец. PR #2 объединён в `main` (merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`).
2. `main` технически не защищена (`protected: false`, ADR-0029) — решение владельца (T-904).
3. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed` — нужно отдельное решение владельца.
4. PostgreSQL 18 против 19; хостинг; верификация источников; привязка фракций к сторонам; политика скриншотов/карт.
5. `min_level`, Passkey и многократные награды вне v1.

## 6. Что требует проверки ChatGPT (ревью PR #3)

1. **Соответствие `DATA_MODEL.md`:** перечень таблиц, типы/ENUM, nullable/NOT NULL, DEFAULT, индексы, UNIQUE, FK и `ON DELETE`; 59 таблиц; все 13 таблиц ревизий с `source_id NOT NULL`/`RESTRICT`; точный SQL CHECK `guide_version_items` и `checklist_items`; составные FK `claim_sources` и историй наград; исторические ссылки на конкретные ревизии; отсутствие T-307/T-608 CHECK и отсутствие лишних таблиц/полей.
2. **Seed:** значения `manual_owner_observation` строго по §4; других игровых записей нет; seed защищён триггером.
3. **Триггеры/неизменяемость:** запрет UPDATE/DELETE ревизий с допустимым переключением `is_current`; append-only; неизменяемость `guide_versions` и дочерних таблиц кампаний; статусная машина; отложенная проверка доказательности `claims` (включая ограничение `manual_owner_observation` для `verified_*`).
4. **Откат:** явные `.down.sql` для всех 11 миграций; атомарность шага (одно выделенное соединение `pool.connect()`, `BEGIN`/down-SQL/`DELETE`/`COMMIT` только через `connection.query()`, `ROLLBACK` на том же соединении, `release()` в `finally`); проверка сопоставления журнала (несопоставленные записи → ошибка); защита от отката не-`_test` БД; результаты частичного/полного отката, инъекции ошибок и повторного применения.
5. **Тесты:** полнота покрытия Part D (P1–P7/N1–N13, checklist_items, составные FK, `character_choices`, исторические ссылки, seed, `source_id`).
6. **Границы объёма и безопасность:** нет аутентификации, `/api/health`, CI, Docker, pg-boss/`job_runs`, игровых данных и промокодов; `.env` не в Git, в логах нет строки подключения/пароля; `.env.example` только с плейсхолдерами; `main` не изменялся напрямую; PR #3 открыт и не смержен.

## 7. Какой следующий шаг

1. ChatGPT проверяет PR #3; замечания (если есть) вносятся в ветку `feat/step-1-postgres-drizzle`.
2. Владелец выполняет merge PR #3 в `main`.
3. Следующая задача этапа 1 — **T-103**: приватный доступ одного владельца (email + пароль, Argon2id, серверные сессии, защита маршрутов). Затем T-104…T-108.
4. До merge PR #3 новые задачи не начинаются; `main` напрямую не изменяется.
