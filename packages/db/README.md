# `@stalcraft/db` — PostgreSQL 18 + Drizzle ORM

Пакет владеет схемой БД, Drizzle-миграциями и доступом к PostgreSQL. **UI и другие пакеты не подключаются к PostgreSQL напрямую** — только через `@stalcraft/db` (`./client`, `./schema`).

## Стек (фактические версии)

- PostgreSQL **18.7** (требование: major 18; проверяется `assertPostgres18`)
- Drizzle ORM **0.45.4** (адаптер `drizzle-orm/node-postgres`), драйвер `pg` **8.23.1**
- Drizzle Kit **0.31.11** (генерация и проверка миграций)
- `tsx` 4.23.16 (запуск TS-скриптов), Vitest 5.1.2 (интеграционные тесты)

## Экспорты

| Путь                   | Назначение                                                                                                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@stalcraft/db`        | реэкспорт клиента и схемы                                                                                                                                                                                                                                                        |
| `@stalcraft/db/client` | `createDbClient`, `checkConnection`, `checkDatabaseHealth` (+ `HEALTH_CHECK_TIMEOUT_MS`), `assertPostgres18`, `redactDatabaseUrl`, `loadLocalEnv`, `getDatabaseUrl`; реэкспорт `PgClient` и типа `PgPoolClient` из `pg` для выделенных соединений (временная БД restore в T-802) |
| `@stalcraft/db/schema` | все таблицы и ENUM-типы Drizzle                                                                                                                                                                                                                                                  |

## Окружение

Скопируйте `.env.example` в `.env` (файл `.env` игнорируется Git) и укажите:

- `DATABASE_URL` — строка подключения к PostgreSQL 18 для приложения/миграций;
- `TEST_DATABASE_URL` — одноразовая тестовая БД, имя которой **обязательно заканчивается на `_test`** (тесты и откат полностью пересоздают её).

Строка подключения никогда не выводится в лог: в JSON-логах используется только `redactDatabaseUrl()` (`postgresql://host:port/database`, без логина, пароля и query-параметров). Пароли и иные секреты в репозиторий не коммитятся.

## Команды (из корня репозитория)

| Команда            | Что делает                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `pnpm db:verify`   | проверка подключения к PostgreSQL 18 и вывод безопасной сводки (без секретов)                              |
| `pnpm db:generate` | `drizzle-kit generate` — новая миграция по изменению схемы (`packages/db/src/schema`)                      |
| `pnpm db:check`    | `drizzle-kit check` — проверка консистентности миграций/снимка                                             |
| `pnpm db:migrate`  | применяет неприменённые миграции из `drizzle/` (транзакционно, через `drizzle-orm/node-postgres/migrator`) |
| `pnpm db:rollback` | откатывает применённые миграции (по умолчанию все; `-- --steps N` — последние N)                           |
| `pnpm test:db`     | интеграционные тесты на реальном PostgreSQL 18 (`TEST_DATABASE_URL`)                                       |

Те же команды доступны внутри пакета: `pnpm --filter @stalcraft/db <verify|generate|check|migrate|rollback|test|typecheck>`.

## Миграции

Каталог `packages/db/drizzle/`:

| Миграция                                | Содержимое                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0000_extensions_and_enums`             | расширение `citext`, 27 ENUM-типов                                                                                                                                                                                                                                                                                                                                                                       |
| `0001_core_base`                        | `accounts`, `sessions`, `app_settings`, `sources`, `source_snapshots`, `game_versions`, `change_events`                                                                                                                                                                                                                                                                                                  |
| `0002_content_entities`                 | фракции, предметы, задания, шаги, связи, условия, награды шагов, диалоговые узлы/варианты, последствия выбора и их ревизии (20 таблиц)                                                                                                                                                                                                                                                                   |
| `0003_map_collectibles`                 | `map_sources`, `map_layers`, `map_markers`, `collectibles`, `collectible_revisions`, `map_marker_revisions`                                                                                                                                                                                                                                                                                              |
| `0004_reward_campaigns`                 | кампании наград, их ревизии/отзывы, `promo_codes`, `reward_items`, `reward_rules`, `reward_region_rules`, `account_reward_claims`                                                                                                                                                                                                                                                                        |
| `0005_guides`                           | `guides`, `guide_versions`, `guide_version_items`                                                                                                                                                                                                                                                                                                                                                        |
| `0006_characters_progress`              | `characters`, `character_factions`, `playthroughs`, прогресс заданий/шагов, `character_choices`, маркеры/коллекции, `checklists`, `checklist_items`                                                                                                                                                                                                                                                      |
| `0007_character_rewards`                | `character_event_participations`, `character_reward_claims`                                                                                                                                                                                                                                                                                                                                              |
| `0008_claims_evidence`                  | `claims` (12 типизированных FK на ревизии + `CHECK num_nonnulls(...) = 1`), `claim_sources` (составной FK `(snapshot_id, source_id)`), `claim_history`                                                                                                                                                                                                                                                   |
| `0009_integrity_checks_triggers`        | CHECK-ограничения (включая строгие `guide_version_items` и `checklist_items`), триггеры неизменяемости ревизий/гайдов/дочерних таблиц кампаний, append-only, защита seed-источника, статусная машина получений наград, отложенная проверка доказательности `claims`                                                                                                                                      |
| `0010_seed_manual_owner_observation`    | обязательный seed-источник `manual_owner_observation` (значения строго по `DATA_MODEL.md` §4); других игровых записей нет                                                                                                                                                                                                                                                                                |
| `0011_auth_rate_limits`                 | операционная таблица `auth_login_attempts` для rate limit входа (T-103, ADR-0034; не игровые данные)                                                                                                                                                                                                                                                                                                     |
| `0012_job_runs_monitor_jobs`            | журнал запусков фоновых задач `job_runs` и минимальная конфигурация мониторинга `monitor_jobs` (T-108); ENUM `job_type`, `job_run_status`, индексы `(job_type, started_at DESC)`, `(monitor_job_id, started_at DESC)`, `(status)`, `UNIQUE (source_id, schedule_cron)`                                                                                                                                   |
| `0013_source_snapshot_idempotency`      | `source_snapshots.idempotency_key` (`NOT NULL` + `UNIQUE`) для идемпотентности снимков (T-701); аддитивная миграция с backfill `'legacy:'                                                                                                                                                                                                                                                                |     | id`; down-SQL удаляет ограничение и колонку |
| `0014_review_items`                     | ENUM `review_item_status`, таблица `review_items` с 9 типизированными FK и CHECK `num_nonnulls(...) = 1`, индексами и 9 частичными уникальными индексами `(entity_id, change_event_id)`, уникальный индекс `change_events_snapshot_id_uq` на `change_events(snapshot_id)` (T-702); down-SQL удаляет индекс, таблицу и тип                                                                                |
| `0015_impact_analysis`                  | ENUM `impact_subject_type`/`impact_outcome`/`revision_kind`, таблицы `impact_analyses`, `impact_items`, `impact_item_review_items`, колонки `claims.needs_review*`, `guide_versions.source_id`/`change_event_id`/`created_by` и `review_items.resolution_revision_*`, обновлённая функция `enforce_guide_version_immutability` (T-703); down-SQL восстанавливает прежнюю функцию и удаляет новые объекты |
| `0016_reward_items_type_revision_check` | CHECK `reward_items_reward_type_non_item_chk` (`reward_type = 'item' OR item_revision_id IS NULL`), дополняющий CHECK `0009` `reward_items_reward_type_item_chk` до двустороннего соответствия `reward_type` ↔ `item_revision_id` (T-608/T-801); down-SQL удаляет ограничение                                                                                                                            |
| `0017_backup_runs`                      | ENUM `backup_type` (`db_full`, `db_incremental`, `storage_manifest`, `user_export`, `verify_restore`), ENUM `backup_run_status` (`running`, `ok`, `error`), таблица `backup_runs` с FK `job_run_id → job_runs ON DELETE SET NULL` и индексами `(backup_type, started_at DESC)`, `(status)` (T-802); down-SQL удаляет индексы, таблицу и оба типа                                                         |
| `0018_job_runs_started_at_id_index`     | аддитивный индекс `job_runs_started_at_id_idx` на `job_runs (started_at DESC, id DESC)` для списка `/api/monitoring/job-runs` (сортировка и глубокий `OFFSET` без Seq Scan + внешней сортировки; обоснование — `docs/PERFORMANCE.md`, T-804); down-SQL удаляет индекс                                                                                                                                    |
| `0019_sources_no_physical_delete`       | триггеры `sources_no_delete_trg` (запрет `DELETE` строк `sources`), `sources_no_truncate_trg` (запрет `TRUNCATE`, включая `CASCADE`) и `sources_protect_seed_config_trg` (запрет изменения `url`/`fetch_config` seed-источника), функции `prevent_source_delete`, `prevent_source_truncate`, `protect_manual_owner_source_config` (T-201); down-SQL удаляет триггеры и функции                           |
| `0020_audit_log`                        | таблица `audit_log` (FK `actor_account_id → accounts ON DELETE SET NULL`, индекс `audit_log_entity_created_idx (entity_type, entity_id, created_at DESC NULLS LAST)`) и append-only триггер `audit_log_append_only_trg` (T-203); down-SQL удаляет триггер и таблицу, функция `prevent_mutation_append_only()` из `0009` сохраняется                                                                      |

Всего создаётся **68 таблиц** (21 миграция, 35 ENUM-типов); у каждой `id uuid PRIMARY KEY DEFAULT uuidv7()`, составных первичных ключей нет. Все 13 таблиц ревизий имеют `source_id uuid NOT NULL REFERENCES sources(id) ON DELETE RESTRICT`.

Таблицы из `DATA_MODEL.md`, намеренно **не созданные** (вне объёма T-102, T-108, T-701, T-702, T-703, T-802, T-804, T-201 и T-203): `media_assets`, `marker_media` (этап карты), `export_jobs` (этап 8). Таблицы `job_runs` и `monitor_jobs` добавлены миграцией `0012_job_runs_monitor_jobs` (T-108); `review_items` — миграцией `0014_review_items` (T-702); таблицы impact-анализа и колонки `claims`/`guide_versions`/`review_items` — миграцией `0015_impact_analysis` (T-703); CHECK `reward_items` — миграцией `0016_reward_items_type_revision_check` (T-608/T-801); `backup_runs` — миграцией `0017_backup_runs` (T-802); `audit_log` — миграцией `0020_audit_log` (T-203); служебные таблицы pg-boss создаются самим pg-boss в отдельной схеме `pgboss` и в прикладную схему не входят.

## Откат миграций (rollback)

Drizzle Kit **не является системой автоматического отката**: `drizzle-kit generate` создаёт только прямые миграции. Поэтому для каждой миграции явно поддерживается обратная:

- `drizzle/down/<tag>.down.sql` — обратная миграция для каждого `<tag>` из `drizzle/meta/_journal.json`;
- `rollbackMigrations()` (`src/migrations.ts`, используется скриптом `src/scripts/rollback.ts`):
  1. читает журнал миграций и таблицу `drizzle.__drizzle_migrations`;
  2. проверяет сопоставление записей: каждая применённая запись должна соответствовать ровно одной записи журнала по `created_at = journalEntry.when`. Неизвестные, несопоставленные или дублирующиеся записи — ошибка: откат не выполняется, ничего не игнорируется молча;
  3. для каждого шага получает **одно выделенное соединение** через `client.pool.connect()` и выполняет на нём `BEGIN`, `.down.sql`, `DELETE FROM drizzle.__drizzle_migrations WHERE created_at = $1` и `COMMIT` — исключительно через `connection.query()` (без `pool.query()` внутри транзакции);
  4. при любой ошибке выполняет `ROLLBACK` на том же соединении и пробрасывает ошибку — DDL, DML и удаление записи журнала откатываются атомарно, схема и журнал остаются без изменений;
  5. соединение всегда возвращается в пул в `finally`;
  6. после отката `pnpm db:migrate` повторно применяет миграции (Drizzle сравнивает `when` журнала с последней записью в `drizzle.__drizzle_migrations`).

Порядок удаления таблиц в `.down.sql` учитывает внешние ключи (сначала зависимые таблицы); `0000` удаляет ENUM-типы и расширение `citext`.

**Защита от разрушительного отката:** `assertRollbackAllowed()` разрешает откат только для БД, имя которой заканчивается на `_test`. Для любой другой БД требуется явное `ALLOW_DB_ROLLBACK=confirm` (осознанный ручной откат). Никогда не запускайте откат на рабочей/пользовательской БД без резервной копии.

Проверено интеграционными тестами: частичный откат (`--steps 2`) + повторное применение; полный откат (все 19 миграций, в `public` не остаётся таблиц/ENUM, расширение удалено) + повторное применение; повторный `migrate` идемпотентен.

Отдельно проверены атомарность и работа с соединениями при откате:

- успешный шаг отката выполняется на одном выделенном соединении (`pg_backend_pid()` совпадает, незакоммиченные изменения видны на этом соединении и не видны на другом);
- искусственная ошибка внутри down-SQL откатывает DDL/DML, схема, данные и журнал остаются без изменений;
- ошибка после `DELETE` из `drizzle.__drizzle_migrations` откатывает и down-SQL, и удаление записи журнала;
- после ошибки в пуле нет соединений `idle in transaction`, соединение возвращается в пул (в том числе при пуле `max: 1`);
- применённая запись журнала без пары в `_journal.json` (по `created_at`) приводит к отказу отката, а не к молчаливому пропуску.

## Интеграционные тесты

`pnpm test:db` (Vitest, `tests/*.test.ts`) работает **только с реальным PostgreSQL 18** через `TEST_DATABASE_URL` (имя БД должно заканчиваться на `_test`). Перед прогоном схема `public`, схема `drizzle` и расширение `citext` удаляются и миграции применяются заново.

Покрытие:

- применение миграций на чистой БД, идемпотентность повторного запуска, откат и повторное применение;
- 67 таблиц, у каждой одиночный `uuid` PK `id`; 35 ENUM-типов;
- `source_id NOT NULL` и `ON DELETE RESTRICT` у всех 13 таблиц ревизий;
- seed `manual_owner_observation` (все поля) и отсутствие других данных;
- CHECK `guide_version_items`: положительные P1–P7 и отрицательные N1–N13;
- CHECK `checklist_items`: валидные и невалидные комбинации, частичные уникальные индексы;
- составной FK `claim_sources(snapshot_id, source_id)`: снимок чужого источника отклоняется, несколько доказательств одного источника разрешены;
- составные FK `(campaign_revision_id, campaign_id)` в `account_reward_claims` и `character_reward_claims`: ревизия кампании B не попадает в историю кампании A;
- `character_choices`: чужие ревизия узла / вариант / ревизия варианта / прохождение отклоняются; исторические редакции сохраняются;
- исторические ссылки `step_reward_revisions.item_revision_id`, `choice_consequence_revisions.target_*_revision_id`, `reward_items.item_revision_id`;
- неизменяемость ревизий (включая `source_id`), запрет удаления ревизий, допустимость переключения только `is_current`;
- `claims`: ровно одна привязка, запрет `confidence <> 'unconfirmed'` без доказательств, запрет `verified_*` при подтверждении только `manual_owner_observation`;
- статусная машина `claimed`/`used`/`missed`/`skipped`, защита seed-источника, неизменяемость опубликованных версий гайдов и дочерних таблиц кампаний;
- `job_runs` и `monitor_jobs` (T-108): значения по умолчанию и ENUM (`job_type`, `job_run_status`), `UNIQUE (source_id, schedule_cron)`, каскадное удаление `monitor_jobs` при удалении источника, обнуление `monitor_jobs.last_run_id` и `job_runs.monitor_job_id` через `ON DELETE SET NULL`, индексы (включая `DESC`);
- `source_snapshots.idempotency_key` (T-701): `NOT NULL`, `UNIQUE`, дубль 23505;
- `review_items` (T-702): колонки и ENUM `review_item_status`, `CHECK review_items_exactly_one_subject_chk` (0 или 2 привязки отклоняются), 9 FK `ON DELETE CASCADE` и 2 FK `ON DELETE SET NULL`, 3 индекса и 9 частичных уникальных индексов, `change_events_snapshot_id_uq` (уникальность `snapshot_id`), откат/повторное применение `0014_review_items`;
- `guide_versions` (T-801): `source_id NOT NULL`, неизменяемость черновика (`content_snapshot`, `content_hash`, provenance, `published_at`), запрет `published` → `draft` и допустимость `published` → `outdated`, запрет удаления когда-либо опубликованной версии;
- `reward_items` (T-608/T-801, миграция `0016`): двусторонний CHECK — `item` требует `item_revision_id`, остальные типы запрещают его (SQLSTATE `23514`), откат/повторное применение `0016`;
- `backup_runs` (T-802, миграция `0017`): колонки и ENUM `backup_type`/`backup_run_status`, FK `job_run_id → job_runs ON DELETE SET NULL`, индексы `(backup_type, started_at DESC)` и `(status)`, откат/повторное применение `0017`;
- индекс `job_runs_started_at_id_idx` (T-804, миграция `0018`): `(started_at DESC, id DESC)` на `job_runs`, откат/повторное применение `0018`;
- все 13 таблиц ревизий: append-only (UPDATE/DELETE отклоняются `23514`), неизменяемость `source_id`, `revision_no >= 1`; `claim_history` append-only; append-only `reward_campaign_revocations`/`reward_rules`/`reward_region_rules`;
- CHECK accounts/sources/контента/карты/гайдов/прогресса (регион, tier, позиции, self-edge, координаты `0..1`, счётчики, `version_no`, `position`), изоляция прогресса персонажа (активное прохождение, текущая фракция, уникальность claim) и каскадное удаление прогресса.
