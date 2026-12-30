# DATA MODEL — структура базы данных и модель игровых сущностей

> Статус: **ревизия 4 (точечные исправления по итогам третьего независимого ревью PR #1)** — предложение (этап 0). СУБД — PostgreSQL 18, доступ через Drizzle ORM. Точные типы и индексы фиксируются в миграциях этапа 1.
>
> **Конвенция ID:** у **каждой** таблицы первичный ключ `id uuid PRIMARY KEY` (UUID v7). Составных первичных ключей нет; естественные уникальности — через `UNIQUE (...)`.
>
> **Конвенция ссылок:** полиморфные ссылки без FK запрещены. Используются типизированные nullable FK-колонки + строгие `CHECK`-ограничения, гарантирующие соответствие типа ссылки типу сущности (см. §6, §9, §12).
>
> **Дополнение T-103 (ADR-0034):** добавлена операционная таблица `auth_login_attempts` (rate limit входа, §2); игровая модель и остальные таблицы не изменялись.
>
> **Дополнение T-108:** таблицы `monitor_jobs` и `job_runs` (§10) реализованы миграцией `0012_job_runs_monitor_jobs` (ENUM `job_type`, `job_run_status`, индексы, down-SQL). Служебные таблицы pg-boss создаются самим pg-boss в отдельной схеме `pgboss` и в прикладную схему Drizzle не входят.
>
> **Дополнение T-701:** в `source_snapshots` (§4) добавлен обязательный уникальный ключ идемпотентности `idempotency_key text NOT NULL` + `UNIQUE (idempotency_key)` — миграция `0013_source_snapshot_idempotency` (аддитивная: для существующих строк выполняется backfill `'legacy:' || id` при временно отключённом append-only триггере; down-SQL удаляет ограничение и колонку). Остальные таблицы не изменялись.
>
> **Дополнение T-702:** реализована таблица `review_items` (§10) и ENUM `review_item_status` (`open`, `in_progress`, `resolved`, `rejected`) — миграция `0014_review_items` с down-SQL; в `change_events` (§10) добавлен уникальный индекс `change_events_snapshot_id_uq` на `snapshot_id` (не более одного события на снапшот). Для 9 типизированных FK `review_items` применён `ON DELETE CASCADE` (обоснование — в примечании к `review_items` ниже). Остальные таблицы не изменялись.
>
> **Дополнение T-703:** миграция `0015_impact_analysis` (аддитивная, с down-SQL): ENUM `impact_subject_type` (`claim`, `guide`, `quest`, `quest_step`, `quest_edge`, `step_condition`, `step_reward`, `dialogue_option`, `choice_consequence`, `map_marker`, `collectible`, `item`, `faction`, `reward_campaign`), `impact_outcome` (`needs_review`, `recorded`), `revision_kind` (13 типов сущностей + `guide_version`); таблицы `impact_analyses`, `impact_items`, `impact_item_review_items` (§10); у `claims` (§4) — `needs_review`, `needs_review_reason`, `needs_review_change_event_id`, `needs_review_at`; у `guide_versions` (§6) — `source_id NOT NULL` (backfill существующих строк на seed `manual_owner_observation`), `change_event_id`, `created_by` + обновлённая функция триггера неизменяемости; у `review_items` (§10) — `resolution_revision_type`, `resolution_revision_id` + парный CHECK. `0000–0014` не изменялись.
>
> **Дополнение T-801 (T-608):** миграция `0016_reward_items_type_revision_check` (аддитивная, с down-SQL) добавляет CHECK `reward_items_reward_type_non_item_chk` (`reward_type = 'item' OR item_revision_id IS NULL`); существующий CHECK `0009` `reward_items_reward_type_item_chk` (`reward_type <> 'item' OR item_revision_id IS NOT NULL`) сохранён. Вместе они задают двустороннее соответствие `reward_type` ↔ `item_revision_id` (§7). `0000–0015` не изменялись. T-307 (`choice_consequence_revisions`): первоначальная неопределённость устранена делегированным ADR-0036; типизированная матрица и CHECK реализованы в PR #54 (migration `0029_choice_consequence_target_matrix`), который остаётся на review и не меняет `main` до merge.

## 1. Принципы моделирования

1. **Контент ≠ прогресс.** Игровые данные версионируются и принадлежат проекту; прогресс принадлежит конкретному персонажу.
2. **Историческая неизменяемость.** Каждая изменяемая контентная сущность имеет стабильную идентичность (`id`) и неизменяемые ревизии (`*_revisions`, append-only). Сюда входят не только задания/шаги/диалоги/награды/маркеры/коллекции/предметы/фракции, но и **связи и условия** (`quest_edge_revisions`, `step_condition_revisions`), а также **кампании наград** (`reward_campaign_revisions` и их дочерние таблицы). Версия гайда хранит полный неизменяемый `content_snapshot` и ссылки на конкретные ревизии. Изменение любой сущности после патча создаёт новую ревизию и не меняет старые ревизии и опубликованные снимки гайдов.
3. **Всё игровое — через доказательства (claims).** Утверждение без записи в `claim_sources` не может иметь статус выше `unconfirmed`. Подтверждения привязываются к ревизиям заданий/шагов/диалогов/наград/маркеров/коллекций/**предметов/фракций/связей/условий/кампаний**.
4. **Изоляция персонажа.** Таблицы прогресса имеют обязательный `character_id`; уникальные ключи включают его.
5. **Мягкое удаление.** Контентные таблицы — `archived_at`; физическое удаление запрещено (кроме каскада при окончательном удалении аккаунта/персонажа владельцем).

## 2. Аккаунт и доступ (MVP: один владелец, email + пароль)

### `accounts`

| Поле                    | Тип                                                                 | Примечание                                                  |
| ----------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------- |
| id                      | uuid PK                                                             |                                                             |
| email                   | citext UNIQUE NOT NULL                                              |                                                             |
| password_hash           | text NOT NULL                                                       | Argon2id; **Passkey в v1 не поддерживается** (см. ADR-0027) |
| display_name            | text NOT NULL                                                       |                                                             |
| region_code             | text NULL CHECK (region_code IS NULL OR region_code ~ '^[A-Z]{2}$') | ISO 3166-1 alpha-2; для региональных ограничений наград     |
| is_active               | boolean NOT NULL DEFAULT true                                       |                                                             |
| last_login_at           | timestamptz NULL                                                    |                                                             |
| created_at / updated_at | timestamptz NOT NULL                                                |                                                             |

> Ролей и публичных флагов в v1 нет (один владелец, приватный доступ). Гостевой просмотр и Passkey — будущие ADR.

### `sessions`

`id uuid PK`, `account_id uuid FK → accounts ON DELETE CASCADE NOT NULL`, `token_hash text UNIQUE NOT NULL`, `expires_at timestamptz NOT NULL`, `ip text NULL`, `user_agent text NULL`, `created_at timestamptz NOT NULL`. Индексы `(account_id)`, `(expires_at)`.

### `app_settings`

`id uuid PK`, `key text UNIQUE NOT NULL`, `value jsonb NOT NULL`, `updated_at timestamptz NOT NULL`. Пример будущего флага: `public_readonly_enabled` (по умолчанию `false`).

### `auth_login_attempts` (rate limit входа; добавлено в T-103, ADR-0034)

| Поле         | Тип                                | Примечание                                       |
| ------------ | ---------------------------------- | ------------------------------------------------ |
| id           | uuid PK                            |                                                  |
| email        | citext NOT NULL                    | нормализованный email из неудачной попытки входа |
| ip           | text NULL                          | IP клиента (если известен)                       |
| attempted_at | timestamptz NOT NULL DEFAULT now() | время неудачной попытки                          |

Индексы: `(email, attempted_at DESC)`, `(ip, attempted_at DESC)`. Назначение — защита от перебора паролей (скользящее окно 15 минут: не более 5 неудач на email и 20 на IP; при превышении — `429` + `Retry-After`). Не игровые данные; успешный вход очищает неудачные попытки для email; записи старше 24 часов удаляются лениво. Миграция `0011_auth_rate_limits`.

## 3. Персонажи и фракционные ветки

### `factions` / `faction_revisions`

`factions` (идентичность): `id uuid PK`, `code text UNIQUE NOT NULL` (`zarya`, `rubezh`, `zavet`, `mercenaries` — коды фиксируются после утверждения), `sort_order int NOT NULL DEFAULT 0`, `created_at timestamptz NOT NULL`, `updated_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.

`faction_revisions` (шаблон ревизий, §5.0): `name text NOT NULL`, `side enum('stalker','bandit','neutral') NULL` (**принадлежность к стороне требует проверки по источникам**), `description text NULL`.

> Подтверждение названия, стороны и прочих характеристик фракции выполняется через `claims` с привязкой `faction_revision_id` (см. §4). Состав «4 ветки: Заря, Рубеж, Завет, Наёмники» взят из брифа владельца; привязка к сторонам не утверждается как игровой факт.

### `characters`

| Поле                    | Тип                                           | Примечание      |
| ----------------------- | --------------------------------------------- | --------------- |
| id                      | uuid PK                                       |                 |
| account_id              | uuid FK → accounts ON DELETE CASCADE NOT NULL |                 |
| name                    | text NOT NULL                                 | имя персонажа   |
| side                    | enum(`stalker`,`bandit`) NOT NULL             | сторона         |
| notes                   | text NULL                                     |                 |
| is_archived             | boolean NOT NULL DEFAULT false                | мягкое удаление |
| created_at / updated_at | timestamptz NOT NULL                          |                 |

Индексы: `(account_id, is_archived)`. `faction_id` в `characters` отсутствует — истина о текущей фракции только в `character_factions`.

### `character_factions` (история выбора/смены ветки)

| Поле         | Тип                                             | Примечание                                |
| ------------ | ----------------------------------------------- | ----------------------------------------- |
| id           | uuid PK                                         |                                           |
| character_id | uuid FK → characters ON DELETE CASCADE NOT NULL |                                           |
| faction_id   | uuid FK → factions ON DELETE RESTRICT NOT NULL  | ссылка на стабильную идентичность фракции |
| selected_at  | timestamptz NOT NULL                            |                                           |
| locked_at    | timestamptz NULL                                | когда выбор зафиксирован                  |
| is_current   | boolean NOT NULL DEFAULT true                   |                                           |
| note         | text NULL                                       |                                           |

Ограничения: `UNIQUE (character_id, faction_id, selected_at)`; частичный уникальный индекс `UNIQUE (character_id) WHERE is_current = true`; индекс `(faction_id)`.

### `playthroughs` (прохождение персонажа — контекст выборов)

| Поле             | Тип                                              | Примечание                       |
| ---------------- | ------------------------------------------------ | -------------------------------- |
| id               | uuid PK                                          |                                  |
| character_id     | uuid FK → characters ON DELETE CASCADE NOT NULL  |                                  |
| guide_version_id | uuid FK → guide_versions ON DELETE SET NULL NULL | по какому гайду идёт прохождение |
| title            | text NOT NULL                                    |                                  |
| started_at       | timestamptz NOT NULL                             |                                  |
| finished_at      | timestamptz NULL                                 |                                  |
| is_active        | boolean NOT NULL DEFAULT true                    |                                  |

Ограничения: `UNIQUE (id, character_id)`; частичный уникальный индекс `UNIQUE (character_id) WHERE is_active = true`; индекс `(character_id)`.

**Правила T-401 (реализация в PR #55):** все чтения и изменения профилей выполняются с фильтром по `characters.account_id`, поэтому UUID чужого персонажа не открывает и не изменяет запись. Смена фракции блокирует строку персонажа, снимает `is_current` с предыдущей записи и добавляет новую; прежние строки не удаляются. Частичный уникальный индекс остаётся защитой от гонки «две текущие фракции». Поле `faction_revisions.side` отображается как справочная информация и не используется для запрета фракции по стороне персонажа, поскольку это соответствие требует подтверждения источниками. Создание прохождения сериализуется блокировкой строки персонажа; частичный индекс разрешает только одно активное прохождение. Завершение устанавливает `finished_at` и сохраняет строку в истории. Архивация — мягкая: фракции и прохождения сохраняются. T-401 использует существующую миграцию `0006_characters_progress`; новая миграция не требуется.

## 4. Источники, доказательства и достоверность

### `sources`

| Поле                              | Тип                                                                                                                                         | Примечание                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| id                                | uuid PK                                                                                                                                     |                                                                                                  |
| code                              | text UNIQUE NOT NULL                                                                                                                        | напр. `official-news`                                                                            |
| title                             | text NOT NULL                                                                                                                               |                                                                                                  |
| url                               | text NOT NULL                                                                                                                               | основной URL                                                                                     |
| source_type                       | enum(`official_site`,`official_news`,`official_social`,`patch_notes`,`wiki`,`community_guide`,`video`,`owner_observation`,`other`) NOT NULL | `owner_observation` — для ручных наблюдений владельца (seed-источник `manual_owner_observation`) |     |
| tier                              | smallint NOT NULL CHECK (tier BETWEEN 0 AND 4)                                                                                              | см. ARCHITECTURE §5                                                                              |
| license_note                      | text NULL                                                                                                                                   | условия использования/цитирования                                                                |
| fetch_config                      | jsonb NOT NULL DEFAULT '{}'                                                                                                                 | селекторы, частота, заголовки, лимиты                                                            |
| is_active                         | boolean NOT NULL DEFAULT true                                                                                                               |                                                                                                  |
| last_checked_at / last_success_at | timestamptz NULL                                                                                                                            |                                                                                                  |
| created_at / updated_at           | timestamptz NOT NULL                                                                                                                        |                                                                                                  |

### `source_snapshots` (append-only)

| Поле               | Тип                                           | Примечание                                                                                      |
| ------------------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| id                 | uuid PK                                       |                                                                                                 |
| source_id          | uuid FK → sources ON DELETE RESTRICT NOT NULL |                                                                                                 |
| fetched_at         | timestamptz NOT NULL                          |                                                                                                 |
| url                | text NOT NULL                                 | фактический URL запроса                                                                         |
| http_status        | int NOT NULL                                  |                                                                                                 |
| content_hash       | text NOT NULL                                 | SHA-256 нормализованного содержимого                                                            |
| raw_object_key     | text NOT NULL                                 | ключ в S3 (сырой ответ); content-addressed: `source-snapshots/<sourceId>/<sha256(rawBody)>.raw` |
| normalized_text    | text NULL                                     | извлечённый текст для диффа                                                                     |
| diff_from_previous | jsonb NULL                                    | сводка отличий                                                                                  |
| idempotency_key    | text NOT NULL                                 | T-701: ключ идемпотентности логического опроса (`source_monitor:<monitorJobId>:<queueJobId>`)   |
| created_at         | timestamptz NOT NULL                          |                                                                                                 |

Индексы: `(source_id, fetched_at DESC)`, `(content_hash)`. Ограничения: `UNIQUE (id, source_id)` — для составного FK из `claim_sources` (см. ниже); `UNIQUE (idempotency_key)` (T-701) — защита от дублей снапшота одного логического опроса на уровне БД (вставка выполняется с `ON CONFLICT (idempotency_key) DO NOTHING`). Триггер: только INSERT (append-only).

> **Реализация (T-701, миграция `0013_source_snapshot_idempotency`):** колонка `idempotency_key` добавлена как `text NOT NULL` с уникальным ограничением `source_snapshots_idempotency_key_unique`. Миграция аддитивная и безопасна для непустой таблицы: колонка добавляется nullable, существующие строки получают `'legacy:' || id` при временно отключённом триггере `source_snapshots_append_only_trg`, затем устанавливается `NOT NULL` и создаётся `UNIQUE`. Down-SQL `drizzle/down/0013_source_snapshot_idempotency.down.sql` удаляет ограничение и колонку. Снимок остаётся неизменяемым (UPDATE/DELETE запрещены триггером).

### Обязательный seed-источник `manual_owner_observation`

Для ручных наблюдений владельца (когда игровой факт внесён вручную без внешнего URL) миграция этапа 1 создаёт запись `sources`:

| Поле         | Значение                                                                  |
| ------------ | ------------------------------------------------------------------------- |
| code         | `manual_owner_observation`                                                |
| title        | «Ручное наблюдение владельца»                                             |
| url          | `manual://owner-observation`                                              |
| source_type  | `owner_observation`                                                       |
| tier         | `3` (личное наблюдение, не официальный источник)                          |
| license_note | «Внутреннее наблюдение владельца; не является официальным подтверждением» |
| fetch_config | `{"manual": true}`                                                        |
| is_active    | `true`                                                                    |

Правила:

- Каждая ревизия обязана иметь `source_id NOT NULL` (см. §5.0); для ручного ввода используется `manual_owner_observation`.
- Доказательства (`claim_sources`) обязательны и для ручных наблюдений: `source_id = manual_owner_observation.id`, `url = 'manual://owner-observation'`, `locator`/`quote` описывают, что и когда наблюдал владелец.
- Утверждение, подтверждённое только `manual_owner_observation`, не может получить статус выше `community` (не `verified_official`/`verified_multi`).
- Seed-источник не удаляется и не деактивируется (защищено триггером/проверкой сервиса).

### Seed-кандидат официальной базы предметов EXBO (T-206)

Миграция `0022_seed_stalzone_item_database` добавляет второй источник в статусе **неактивен**. Это только регистрационная запись; она не создаёт снимки, расписания или задания опроса.

| Поле           | Значение                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`         | `stalzone_item_database_github`                                                                                                             |
| `title`        | «EXBO: база предметов STALZONE (GitHub)»                                                                                                    |
| `url`          | `https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main`                                                                   |
| `source_type`  | `official_site` (официальный first-party ресурс в рамках существующего ENUM)                                                                |
| `tier`         | `0` (официальный источник EXBO)                                                                                                             |
| `license_note` | Apache-2.0; GitHub API retrieval и embedding item icons разрешены документацией EXBO; сохранять LICENSE/атрибуцию и pin upstream commit SHA |
| `fetch_config` | `{"adapter":"http","timeoutMs":15000,"maxResponseBytes":1048576,"maxRedirects":2,"rateLimitPerMinute":1}`                                   |
| `is_active`    | `false`                                                                                                                                     |

Endpoint возвращает только GitHub commit metadata для ветки `main`; это позволит в дальнейшем обнаруживать новую upstream-ревизию. Сам каталог предметов, изображения и JSON импортируются отдельным контролируемым importer после проверки размера/схемы и фиксации upstream SHA. OAuth API EXBO не требуется для чтения публичного GitHub API. Запись не подтверждает квесты/диалоги и не создаёт утверждений о них.

### `claims` (утверждения с типизированной привязкой к ревизиям)

| Поле                           | Тип                                                                                                                       | Примечание                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| id                             | uuid PK                                                                                                                   |                                                                            |
| claim_key                      | text NOT NULL                                                                                                             | ключ факта, напр. `reward.items`, `faction.side`, `item.name`              |
| value                          | jsonb NOT NULL                                                                                                            | значение факта                                                             |
| confidence                     | enum(`verified_official`,`verified_multi`,`community`,`unconfirmed`,`disputed`,`outdated`) NOT NULL DEFAULT 'unconfirmed' |                                                                            |
| verified_at                    | timestamptz NULL                                                                                                          |                                                                            |
| verified_by                    | uuid FK → accounts ON DELETE SET NULL NULL                                                                                |                                                                            |
| game_version_id                | uuid FK → game_versions ON DELETE RESTRICT NULL                                                                           |                                                                            |
| notes                          | text NULL                                                                                                                 |                                                                            |
| quest_revision_id              | uuid FK → quest_revisions ON DELETE RESTRICT NULL                                                                         | ровно одна типизированная привязка (см. CHECK)                             |
| quest_step_revision_id         | uuid FK → quest_step_revisions ON DELETE RESTRICT NULL                                                                    |                                                                            |
| dialogue_option_revision_id    | uuid FK → dialogue_option_revisions ON DELETE RESTRICT NULL                                                               |                                                                            |
| choice_consequence_revision_id | uuid FK → choice_consequence_revisions ON DELETE RESTRICT NULL                                                            |                                                                            |
| step_reward_revision_id        | uuid FK → step_reward_revisions ON DELETE RESTRICT NULL                                                                   |                                                                            |
| quest_edge_revision_id         | uuid FK → quest_edge_revisions ON DELETE RESTRICT NULL                                                                    |                                                                            |
| step_condition_revision_id     | uuid FK → step_condition_revisions ON DELETE RESTRICT NULL                                                                |                                                                            |
| map_marker_revision_id         | uuid FK → map_marker_revisions ON DELETE RESTRICT NULL                                                                    |                                                                            |
| collectible_revision_id        | uuid FK → collectible_revisions ON DELETE RESTRICT NULL                                                                   |                                                                            |
| item_revision_id               | uuid FK → item_revisions ON DELETE RESTRICT NULL                                                                          | **добавлено:** подтверждение предметов                                     |
| faction_revision_id            | uuid FK → faction_revisions ON DELETE RESTRICT NULL                                                                       | **добавлено:** подтверждение фракций (название, сторона и др.)             |
| reward_campaign_revision_id    | uuid FK → reward_campaign_revisions ON DELETE RESTRICT NULL                                                               |                                                                            |
| needs_review                   | boolean NOT NULL DEFAULT false                                                                                            | **добавлено (T-703):** пометка «требует проверки» (не меняет `confidence`) |
| needs_review_reason            | text NULL                                                                                                                 | причина пометки (T-703)                                                    |
| needs_review_change_event_id   | uuid FK → change_events ON DELETE SET NULL NULL                                                                           | событие, вызвавшее пометку (T-703)                                         |
| needs_review_at                | timestamptz NULL                                                                                                          | когда помечен (T-703)                                                      |
| created_at / updated_at        | timestamptz NOT NULL                                                                                                      |                                                                            |

Ограничение:

```sql
ALTER TABLE claims ADD CONSTRAINT claims_exactly_one_subject_chk CHECK (
  num_nonnulls(
    quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
    choice_consequence_revision_id, step_reward_revision_id, quest_edge_revision_id,
    step_condition_revision_id, map_marker_revision_id, collectible_revision_id,
    item_revision_id, faction_revision_id, reward_campaign_revision_id
  ) = 1
);
```

Индексы по каждой FK-колонке; индекс `(confidence)`.
**Правило доказательности (сервис + data-quality тест + триггер):** запись `claims` со статусом `confidence <> 'unconfirmed'` невозможна без хотя бы одной записи `claim_sources` для этого claim (проверяется в транзакции с блокировкой; попытка зафиксировать статус выше `unconfirmed` без доказательства отклоняется).

> **Реализация T-304 (миграция `0028_guide_version_publish_transition`):** версии создаются как `draft`, переходят `draft → in_review → published`; прямой `INSERT` в `published` или с `published_at`/`published_by` запрещён. При первой публикации поля назначения времени и автора устанавливаются ровно один раз вместе с `in_review → published`; последующее изменение/удаление этих метаданных запрещено. `packages/core/src/guides/snapshot.ts` сортирует ключи объектов, сохраняет порядок массивов, запрещает не-JSON значения/циклы и ограничивает snapshot 2 МиБ; SHA-256 проверяется при создании, отправке на ревью, публикации и чтении. Сервис требует точное соответствие каждого JSON item ↔ `guide_version_items` (position/type/revisionId или note); отложенный SQL trigger повторяет проверку на `COMMIT`, включая прямые SQL-вставки. Owner-only API: `GET/POST /api/guides`, `GET/POST /api/guides/{slug}/versions`, `GET /api/guides/{slug}/versions/{versionNo}`, `POST .../{versionNo}/review`, `POST .../{versionNo}/publish`. Опубликованный рендер не делает JOIN с живыми ревизиями — единственный источник тела гайда `content_snapshot`. Существующие P1–P7/N1–N13 CHECK-тесты сохранены и используются без дублирующих ограничений.

> **Реализация T-703 (миграция `0015_impact_analysis`):** `needs_review` — отдельный от `confidence` булев флаг (`DEFAULT false`), индексы `claims_needs_review_idx` и `claims_needs_review_change_event_idx`; пометка выполняется Impact Analyzer только для claims, связанных с изменённым источником через `claim_sources`, с записью аудита в `claim_history` (`oldValue`/`newValue` с `needsReview`, причина, `change_event_id`); автоматического снятия пометки или возврата `confidence` нет — решение принимает владелец явно. `needs_review_change_event_id` — `ON DELETE SET NULL`.

### `claim_sources` (доказательства; несколько на один источник допускаются)

| Поле        | Тип                                           | Примечание                              |
| ----------- | --------------------------------------------- | --------------------------------------- |
| id          | uuid PK                                       |                                         |
| claim_id    | uuid FK → claims ON DELETE CASCADE NOT NULL   |                                         |
| source_id   | uuid FK → sources ON DELETE RESTRICT NOT NULL |                                         |
| snapshot_id | uuid FK NULL                                  | снимок того же источника (составной FK) |
| url         | text NOT NULL                                 | конкретная ссылка на фрагмент           |
| quote       | text NULL                                     | цитата/фрагмент                         |
| locator     | text NULL                                     | якорь/таймкод/селектор                  |
| seen_at     | timestamptz NOT NULL                          |                                         |

Ограничения:

- **Несколько доказательств одного источника:** уникальности `(claim_id, source_id)` нет; индекс `(claim_id, source_id)`.
- **Снимок обязан принадлежать тому же источнику:**

```sql
ALTER TABLE source_snapshots ADD CONSTRAINT source_snapshots_id_source_key UNIQUE (id, source_id);
ALTER TABLE claim_sources ADD CONSTRAINT claim_sources_snapshot_same_source_fk
  FOREIGN KEY (snapshot_id, source_id) REFERENCES source_snapshots (id, source_id)
  ON DELETE RESTRICT;
```

MATCH SIMPLE (по умолчанию): при `snapshot_id IS NULL` условие не проверяется, при непустом `snapshot_id` требуется существование пары `(snapshot_id, source_id)` — то есть снимок другого источника вставить нельзя. Тест: `claim_sources` с `snapshot_id` от чужого `source_id` → ошибка FK.

- Триггер: только INSERT (исправления — новой строкой).

### `claim_history` (append-only; T-203)

`id uuid PK`, `claim_id uuid FK → claims ON DELETE CASCADE NOT NULL`, `old_value jsonb NULL`, `new_value jsonb NULL`, `old_confidence enum NULL`, `new_confidence enum NULL`, `reason text NULL`, `changed_by uuid FK → accounts ON DELETE SET NULL NULL`, `change_event_id uuid FK → change_events ON DELETE SET NULL NULL`, `created_at timestamptz NOT NULL`. Индекс `(claim_id, created_at)`. Триггер `claim_history_append_only_trg` запрещает UPDATE/DELETE (ошибка `23514`). Записи создаёт только `reviewClaim` (T-203) в одной транзакции с обновлением `claims` и вставкой в `audit_log`: точные old/new `value` и `confidence`, обязательная `reason`, `changed_by` = владелец, `change_event_id` только при реальном событии.

## 5. Игровые сущности: идентичность + неизменяемые ревизии

### 5.0 Общий шаблон ревизий (применяется ко всем `*_revisions`)

- Базовая таблица идентичности: `id uuid PK`, стабильные ключи/связи, `created_at`, `updated_at`, `archived_at NULL`.
- Таблица ревизий: `id uuid PK`, `<entity>_id uuid FK NOT NULL`, `revision_no int NOT NULL CHECK (revision_no >= 1)`, `game_version_id uuid FK → game_versions ON DELETE RESTRICT NULL`, поля содержимого, `confidence enum(...) NOT NULL DEFAULT 'unconfirmed'`, **`source_id uuid NOT NULL FK → sources ON DELETE RESTRICT`** (источник ревизии; NULL запрещён, удаление источника при наличии ревизий запрещено), `verified_at timestamptz NULL`, `verified_by uuid FK → accounts ON DELETE SET NULL NULL`, `change_summary text NULL`, `change_event_id uuid FK → change_events ON DELETE SET NULL NULL`, `created_by uuid FK → accounts ON DELETE SET NULL NULL`, `is_current boolean NOT NULL DEFAULT true`, `created_at timestamptz NOT NULL` (дата ревизии), `UNIQUE (<entity>_id, revision_no)`, частичный уникальный индекс `UNIQUE (<entity>_id) WHERE is_current = true`.
- Триггеры: `BEFORE UPDATE/DELETE` запрещают изменение содержимого (включая `source_id`) и удаление строк ревизий; допускается только снятие/установка `is_current` в контролируемой транзакции (при создании новой ревизии). `sources` не удаляются физически (`ON DELETE RESTRICT` + триггер запрета DELETE для источников, на которые есть ссылки; для seed-источника — полный запрет DELETE).
- Новая ревизия всегда получает `source_id` (NOT NULL; для ручных наблюдений — `manual_owner_observation`), `created_at`, `change_event_id` (если создана по событию) и `change_summary`; после создания новой ревизии impact-analyzer переводит связанные гайды в `needs_review` (старые `content_snapshot` не изменяются).

### 5.1 Политика ссылок: конкретные ревизии vs стабильные идентификаторы

| Где ссылка                                                                                                                                                        | Что используется                   | Почему                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `step_reward_revisions.item_revision_id`                                                                                                                          | конкретная ревизия предмета        | награда шага в исторической редакции должна показывать предмет той редакции                                                                                                                                                                                    |
| `choice_consequence_revisions.target_quest_revision_id` / `target_step_revision_id` / `target_item_revision_id`                                                   | конкретные ревизии цели            | последствие выбора сохраняет историческую цель (какая редакция задания/шага/предмета действовала тогда)                                                                                                                                                        |
| `reward_items.item_revision_id`                                                                                                                                   | конкретная ревизия предмета        | состав награды неизменяемой ревизии кампании фиксирует предмет на момент публикации                                                                                                                                                                            |
| `character_choices.dialogue_node_revision_id` / `dialogue_option_revision_id`                                                                                     | конкретные ревизии узла и варианта | прохождение сохраняет исходный текст/вариант, доступный персонажу при выборе                                                                                                                                                                                   |
| `guide_version_items.*_revision_id`                                                                                                                               | конкретные ревизии                 | версия гайда ссылается на точные редакции                                                                                                                                                                                                                      |
| `map_marker_revisions.quest_id` / `quest_step_id` / `collectible_id`                                                                                              | стабильные идентификаторы          | это ссылки «точка относится к заданию/коллекции» внутри неизменяемой ревизии маркера; историческое содержание задания/коллекции фиксируется ревизией маркера и `content_snapshot` гайда                                                                        |
| `character_quest_status.quest_id`, `character_step_progress.step_id`, `character_markers.marker_id`, `character_collectibles.collectible_id`, `checklist_items.*` | стабильные идентификаторы          | это **состояние прогресса** персонажа, а не исторический контент: прогресс привязан к логической сущности и сохраняется через патчи; исторические версии гайдов остаются неизменными за счёт `content_snapshot` и ревизий, а не за счёт дублирования прогресса |
| `*_revisions.<parent>_id` (например, `quest_step_revisions.quest_step_id`, `quest_step_revisions` → `quest_steps`)                                                | стабильная идентичность родителя   | ревизия принадлежит логической сущности; содержимое ревизии неизменяемо                                                                                                                                                                                        |

Правило: **если ссылка входит в исторический контент (ревизия, снимок гайда, выбор персонажа, состав награды), она пиннит конкретную ревизию; если это идентичность/прогресс — используется стабильный id, а историческая неизменяемость обеспечивается снимками и ревизиями.**

### `game_versions`

`id uuid PK`, `label text UNIQUE NOT NULL`, `released_at date NULL`, `source_id uuid FK → sources ON DELETE SET NULL NULL`, `notes text NULL`, `is_current boolean NOT NULL DEFAULT false`, `created_at timestamptz NOT NULL`. Частичный уникальный индекс `UNIQUE (is_current) WHERE is_current = true`.

### `items` / `item_revisions`

`items`: `id uuid PK`, `slug text UNIQUE NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.
`item_revisions` (шаблон): `name text NOT NULL`, `item_type enum('weapon','armor','artifact','consumable','currency','cosmetic','collectible','other') NULL`, `icon_object_key text NULL`, `description text NULL`.

### `quests` / `quest_revisions`

`quests`: `id uuid PK`, `slug text UNIQUE NOT NULL`, `quest_type enum('main','side','faction','daily','event','collection','other') NOT NULL`, `side_scope enum('any','stalker','bandit') NOT NULL DEFAULT 'any'`, `faction_id uuid FK → factions ON DELETE RESTRICT NULL`, `created_at timestamptz NOT NULL`, `updated_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.
`quest_revisions` (шаблон): `title text NOT NULL`, `summary text NULL`, `level_hint text NULL`.

### `quest_steps` / `quest_step_revisions`

`quest_steps`: `id uuid PK`, `quest_id uuid FK → quests ON DELETE RESTRICT NOT NULL`, `step_key text NOT NULL`, `position int NOT NULL CHECK (position >= 0)`, `created_at timestamptz NOT NULL`, `updated_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (quest_id, step_key)`, `UNIQUE (quest_id, position)`.
`quest_step_revisions` (шаблон): `title text NOT NULL`, `description text NOT NULL`, `step_type enum('talk','visit','collect','kill','deliver','choose','use','other') NOT NULL`.

### `quest_edges` / `quest_edge_revisions` (**добавлено:** версионирование зависимостей)

`quest_edges` (идентичность): `id uuid PK`, `from_quest_id uuid FK → quests ON DELETE CASCADE NOT NULL`, `to_quest_id uuid FK → quests ON DELETE CASCADE NOT NULL`, `relation enum('prerequisite','unlocks','excludes','alternative') NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (from_quest_id, to_quest_id, relation)`, `CHECK (from_quest_id <> to_quest_id)`.
`quest_edge_revisions` (шаблон): `condition jsonb NULL`.

### `step_conditions` / `step_condition_revisions` (**добавлено:** версионирование условий)

`step_conditions` (идентичность): `id uuid PK`, `step_id uuid FK → quest_steps ON DELETE CASCADE NOT NULL`, `condition_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (step_id, condition_key)`.
`step_condition_revisions` (шаблон): `condition_type enum('has_item','choice_made','quest_done','faction','reputation','other') NOT NULL`, `params jsonb NOT NULL DEFAULT '{}'`, `description text NULL`.

> Изменение зависимости задания или условия шага = новая ревизия в `quest_edge_revisions`/`step_condition_revisions` с `source_id` и датой; старая ревизия и `content_snapshot` опубликованных гайдов не меняются; связанные гайды получают `needs_review` через `review_items`.

### `step_rewards` / `step_reward_revisions` (единая таблица наград шагов; `quest_rewards` не существует)

`step_rewards`: `id uuid PK`, `step_id uuid FK → quest_steps ON DELETE CASCADE NOT NULL`, `reward_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (step_id, reward_key)`.
`step_reward_revisions` (шаблон): `item_revision_id uuid FK → item_revisions ON DELETE RESTRICT NULL` (ссылка на конкретную ревизию предмета для исторической точности), `reward_type enum('item','currency','reputation','experience','cosmetic','access','other') NOT NULL`, `amount numeric NULL`, `note text NULL`, `is_optimal boolean NOT NULL DEFAULT false`, `CHECK (reward_type <> 'item' OR item_revision_id IS NOT NULL)`.

> Награда за завершение задания привязывается к последнему шагу (отдельной таблицы `quest_rewards` нет).

### `dialogue_nodes` / `dialogue_node_revisions`

`dialogue_nodes`: `id uuid PK`, `dialogue_id uuid NOT NULL`, `quest_id uuid FK → quests ON DELETE RESTRICT NULL`, `step_id uuid FK → quest_steps ON DELETE RESTRICT NULL`, `node_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (dialogue_id, node_key)`. Индексы `(quest_id)`, `(step_id)`.
`dialogue_node_revisions` (шаблон): `speaker text NOT NULL`, `npc_name text NULL`, `text text NOT NULL`, `position int NOT NULL CHECK (position >= 0)`, `UNIQUE (id, node_id)` (для составного FK из `character_choices`).

### `dialogue_options` / `dialogue_option_revisions`

`dialogue_options`: `id uuid PK`, `node_id uuid FK → dialogue_nodes ON DELETE CASCADE NOT NULL`, `option_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (node_id, option_key)`, `UNIQUE (id, node_id)`.
`dialogue_option_revisions` (шаблон): `text text NOT NULL`, `position int NOT NULL CHECK (position >= 0)`, `next_node_id uuid FK → dialogue_nodes ON DELETE SET NULL NULL`, `requirement jsonb NULL`, `is_recommended boolean NOT NULL DEFAULT false`, `recommendation_reason text NULL`, `UNIQUE (id, option_id)` (для составного FK из `character_choices`).

> `is_recommended = true` допустимо только при `confidence IN ('verified_official','verified_multi')` и наличии доказательств в `claim_sources`.

### `choice_consequences` / `choice_consequence_revisions`

`choice_consequences`: `id uuid PK`, `option_id uuid FK → dialogue_options ON DELETE CASCADE NOT NULL`, `consequence_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (option_id, consequence_key)`.
`choice_consequence_revisions` (шаблон): `consequence_type enum('reward','reputation','quest_unlock','quest_block','dialogue_change','item','other') NOT NULL`, `target_quest_revision_id uuid FK → quest_revisions ON DELETE RESTRICT NULL`, `target_step_revision_id uuid FK → quest_step_revisions ON DELETE RESTRICT NULL`, `target_item_revision_id uuid FK → item_revisions ON DELETE RESTRICT NULL`, `params jsonb NOT NULL DEFAULT '{}'`, `description text NOT NULL`, `is_positive boolean NULL`, `CHECK (num_nonnulls(target_quest_revision_id, target_step_revision_id, target_item_revision_id) <= 1)`.

> **Историческая точность:** последствия выбора ссылаются на конкретные ревизии целей (`*_revision_id`), а не на «живые» сущности: после патча старый выбор по-прежнему указывает на ту редакцию задания/шага/предмета, которая действовала на момент выбора. Стабильная идентичность цели при необходимости получается через FK ревизии (например, `quest_revisions.quest_id`).
>
> **T-307 — утверждённая для реализации матрица (ADR-0036, PR #54):** `target_*` — непосредственно затрагиваемый объект, а не квест/шаг-контекст выбора. `reward`, `reputation`, `dialogue_change` и `other` не имеют target; `quest_unlock` и `quest_block` требуют ровно `target_quest_revision_id`; `item` требует ровно `target_item_revision_id`. `target_step_revision_id` пока запрещён для всех типов. Составные эффекты хранятся несколькими consequence rows; общий/составной reward описывается через `params`, конкретный предмет — отдельной записью `item`. Разрешены точные исторические ревизии без требования `is_current`. Существующий CHECK `num_nonnulls(...) <= 1` сохраняется, а миграция `0029_choice_consequence_target_matrix` добавляет `choice_consequence_revisions_target_matrix_chk` после fail-closed preflight-аудита. Миграция не переписывает append-only данные и останавливается с количеством несовместимых строк по типу.

## 6. Гайды и неизменяемые версии

### `guides`

`id uuid PK`, `slug text UNIQUE NOT NULL`, `title text NOT NULL`, `guide_type enum('walkthrough','quest','faction','collectibles','promo','other') NOT NULL`, `faction_id uuid FK → factions ON DELETE RESTRICT NULL`, `side_scope enum('any','stalker','bandit') NOT NULL DEFAULT 'any'`, `created_at timestamptz NOT NULL`, `updated_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.

### `guide_versions` (append-only; опубликованные версии неизменяемы)

| Поле             | Тип                                                                                 | Примечание                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| id               | uuid PK                                                                             |                                                                                                |
| guide_id         | uuid FK → guides ON DELETE RESTRICT NOT NULL                                        |                                                                                                |
| version_no       | int NOT NULL CHECK (version_no >= 1)                                                | `UNIQUE (guide_id, version_no)`                                                                |
| game_version_id  | uuid FK → game_versions ON DELETE RESTRICT NULL                                     | для какой версии игры                                                                          |
| status           | enum(`draft`,`in_review`,`published`,`needs_review`,`outdated`,`archived`) NOT NULL |                                                                                                |
| change_summary   | text NULL                                                                           | что изменилось относительно прошлой версии                                                     |
| content_snapshot | jsonb NOT NULL                                                                      | полный материализованный снимок гайда на момент публикации                                     |
| content_hash     | text NOT NULL                                                                       | SHA-256 канонизированного `content_snapshot`                                                   |
| published_at     | timestamptz NULL                                                                    |                                                                                                |
| published_by     | uuid FK → accounts ON DELETE SET NULL NULL                                          |                                                                                                |
| source_id        | uuid FK → sources ON DELETE RESTRICT NOT NULL                                       | **добавлено (T-703):** происхождение версии (существующие строки — `manual_owner_observation`) |
| change_event_id  | uuid FK → change_events ON DELETE SET NULL NULL                                     | **добавлено (T-703):** событие-основание                                                       |
| created_by       | uuid FK → accounts ON DELETE SET NULL NULL                                          | **добавлено (T-703):** автор                                                                   |
| created_at       | timestamptz NOT NULL                                                                |                                                                                                |

Ограничения/триггеры: `CHECK (status <> 'published' OR published_at IS NOT NULL)`; `guide_versions_immutability_trg` запрещает вставку сразу в `published` и публикационные поля вне контролируемого перехода; после создания неизменяемы snapshot/hash/идентичность/происхождение, опубликованная версия не удаляется. Разрешённый переход публикации — только `in_review → published` с одноразовой установкой `published_at`/`published_by`; старые опубликованные версии могут стать `needs_review`/`outdated`/`archived`, не меняя содержимого. Отложенный `guide_versions_snapshot_item_refs_trg` / `guide_version_items_snapshot_item_refs_trg` на `COMMIT` сверяет JSON `items` с позициями, `item_type`, точными `revisionId` и текстом note из `guide_version_items`. Индексы `(guide_id, version_no DESC)`, `(status)`. Отображение гайда читает только `content_snapshot` и метаданные.

> **Реализация T-703 (миграция `0015_impact_analysis`):** добавлены `source_id NOT NULL` (`ON DELETE RESTRICT`, backfill существующих строк на seed `manual_owner_observation`), `change_event_id` (`ON DELETE SET NULL`), `created_by` (`ON DELETE SET NULL`) и индекс `guide_versions_source_idx`; функция `enforce_guide_version_immutability` обновлена и дополнительно запрещает изменять эти 3 колонки. Impact Analyzer переводит только реально зависимые `published`-версии в `needs_review` (без изменения `content_snapshot`/`content_hash`). Триггер `enforce_guide_version_immutability` запрещает `DELETE` любой версии, которая когда-либо была опубликована (`OLD.published_at IS NOT NULL OR OLD.status = 'published'`), при любом её текущем статусе (`needs_review`, `outdated`, `archived`); `published_at` неизменяем, переходы `published` → `needs_review`/`outdated`/`archived` разрешены, черновики без `published_at` могут удаляться по прежней политике. `createGuideDraftVersion` всегда вычисляет SHA-256 канонизированного `content_snapshot` и отклоняет несовпадающий переданный `contentHash` (`content_hash_mismatch`) без создания версии; новая версия создаётся сервисом `createGuideDraftVersion` в статусе `draft` с `source_id`, `change_event_id`, `created_by`, `change_summary`, `content_snapshot`, детерминированным `content_hash` (SHA-256 канонизированного JSON); автопубликация не выполняется.

### `guide_version_items` (строгий CHECK соответствия типа и FK)

| Поле                        | Тип                                                                                                       | Примечание                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| id                          | uuid PK                                                                                                   |                                       |
| guide_version_id            | uuid FK → guide_versions ON DELETE CASCADE NOT NULL                                                       |                                       |
| position                    | int NOT NULL CHECK (position >= 0)                                                                        | `UNIQUE (guide_version_id, position)` |
| item_type                   | enum(`quest`,`quest_step`,`dialogue_option`,`map_marker`,`collectible`,`reward_campaign`,`note`) NOT NULL |                                       |
| quest_revision_id           | uuid FK → quest_revisions ON DELETE RESTRICT NULL                                                         |                                       |
| quest_step_revision_id      | uuid FK → quest_step_revisions ON DELETE RESTRICT NULL                                                    |                                       |
| dialogue_option_revision_id | uuid FK → dialogue_option_revisions ON DELETE RESTRICT NULL                                               |                                       |
| map_marker_revision_id      | uuid FK → map_marker_revisions ON DELETE RESTRICT NULL                                                    |                                       |
| collectible_revision_id     | uuid FK → collectible_revisions ON DELETE RESTRICT NULL                                                   |                                       |
| reward_campaign_revision_id | uuid FK → reward_campaign_revisions ON DELETE RESTRICT NULL                                               |                                       |
| note                        | text NULL                                                                                                 | для `item_type = 'note'`              |

**Точное SQL CHECK-ограничение (не только `num_nonnulls = 1`, а соответствие типу):**

```sql
ALTER TABLE guide_version_items
ADD CONSTRAINT guide_version_items_type_ref_chk CHECK (
  (item_type = 'quest' AND quest_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_step_revision_id, dialogue_option_revision_id, map_marker_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'quest_step' AND quest_step_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, dialogue_option_revision_id, map_marker_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'dialogue_option' AND dialogue_option_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, map_marker_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'map_marker' AND map_marker_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'collectible' AND collectible_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     map_marker_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'reward_campaign' AND reward_campaign_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     map_marker_revision_id, collectible_revision_id) = 0)
  OR (item_type = 'note' AND note IS NOT NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     map_marker_revision_id, collectible_revision_id, reward_campaign_revision_id) = 0)
);
```

Индексы по каждой FK-колонке. Правила: для `item_type = 'note'` — все FK NULL и `note IS NOT NULL`; для остальных `item_type` — соответствующий единственный FK NOT NULL, все прочие FK NULL и **`note IS NULL`**.

**Тесты CHECK `guide_version_items` (обязательны в integration-тестах; положительные — вставка проходит, отрицательные — ошибка `23514`/`23503`):**

| №   | `item_type`       | Заполненные поля                                               | Ожидание            |
| --- | ----------------- | -------------------------------------------------------------- | ------------------- |
| P1  | `quest`           | `quest_revision_id`                                            | OK                  |
| P2  | `quest_step`      | `quest_step_revision_id`                                       | OK                  |
| P3  | `dialogue_option` | `dialogue_option_revision_id`                                  | OK                  |
| P4  | `map_marker`      | `map_marker_revision_id`                                       | OK                  |
| P5  | `collectible`     | `collectible_revision_id`                                      | OK                  |
| P6  | `reward_campaign` | `reward_campaign_revision_id`                                  | OK                  |
| P7  | `note`            | `note='...'`, все FK NULL                                      | OK                  |
| N1  | `quest`           | только `quest_step_revision_id`                                | ошибка CHECK        |
| N2  | `quest`           | `quest_revision_id` + `map_marker_revision_id`                 | ошибка CHECK        |
| N3  | `quest`           | `quest_revision_id` + `note='x'` (note у не-note типа)         | ошибка CHECK        |
| N4  | `quest_step`      | только `quest_revision_id`                                     | ошибка CHECK        |
| N5  | `quest_step`      | `quest_step_revision_id` + `note='x'`                          | ошибка CHECK        |
| N6  | `dialogue_option` | только `quest_step_revision_id`                                | ошибка CHECK        |
| N7  | `map_marker`      | только `collectible_revision_id`                               | ошибка CHECK        |
| N8  | `collectible`     | только `map_marker_revision_id`                                | ошибка CHECK        |
| N9  | `reward_campaign` | только `quest_revision_id`                                     | ошибка CHECK        |
| N10 | `note`            | `note` NULL, все FK NULL                                       | ошибка CHECK        |
| N11 | `note`            | любой FK заполнен (например, `quest_revision_id`) + `note='x'` | ошибка CHECK        |
| N12 | любой не-note     | все FK NULL (в т. ч. с `note='x'` или без)                     | ошибка CHECK        |
| N13 | `quest`           | `quest_revision_id` несуществующий UUID                        | ошибка FK (`23503`) |

## 7. Карта, тайники, коллекции, медиа

### `map_sources` (источник карты и его правовой статус)

| Поле                    | Тип                            | Примечание                    |
| ----------------------- | ------------------------------ | ----------------------------- |
| id                      | uuid PK                        |                               |
| title                   | text NOT NULL                  |                               |
| provider                | text NULL                      | автор/провайдер               |
| license_name            | text NOT NULL                  |                               |
| license_url             | text NULL                      |                               |
| attribution_text        | text NOT NULL                  | обязательная строка атрибуции |
| attribution_url         | text NULL                      |                               |
| terms_url               | text NULL                      |                               |
| tile_url_template       | text NULL                      | для тайлового источника       |
| source_object_key       | text NULL                      | для изображения в S3          |
| coordinate_system       | jsonb NOT NULL                 | описание границ/осей          |
| is_allowed              | boolean NOT NULL DEFAULT false | разрешено ли использование    |
| verified_at             | timestamptz NULL               |                               |
| created_at / updated_at | timestamptz NOT NULL           |                               |

`CHECK (tile_url_template IS NOT NULL OR source_object_key IS NOT NULL)`.

### `map_layers`

`id uuid PK`, `map_source_id uuid FK → map_sources ON DELETE RESTRICT NOT NULL`, `code text UNIQUE NOT NULL`, `title text NOT NULL`, `layer_type enum('base_map','region','underground','markers','heatmap','custom') NOT NULL`, `tile_config jsonb NOT NULL DEFAULT '{}'`, `coordinate_system jsonb NOT NULL`, `is_visible_default boolean NOT NULL DEFAULT true`, `sort_order int NOT NULL DEFAULT 0`, `attribution_override text NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`. Индекс `(map_source_id)`.

### `map_markers` / `map_marker_revisions`

`map_markers`: `id uuid PK`, `layer_id uuid FK → map_layers ON DELETE RESTRICT NOT NULL`, `marker_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (layer_id, marker_key)`.
`map_marker_revisions` (шаблон): `marker_type enum('stash','secret','collectible','npc','quest_point','promo','other') NOT NULL`, `title text NOT NULL`, `description text NULL`, `x_norm numeric(9,6) NOT NULL CHECK (x_norm BETWEEN 0 AND 1)`, `y_norm numeric(9,6) NOT NULL CHECK (y_norm BETWEEN 0 AND 1)`, `region_code text NULL`, `quest_id uuid FK → quests ON DELETE RESTRICT NULL`, `quest_step_id uuid FK → quest_steps ON DELETE RESTRICT NULL`, `collectible_id uuid FK → collectibles ON DELETE RESTRICT NULL`.

### `collectibles` / `collectible_revisions`

`collectibles`: `id uuid PK`, `code text UNIQUE NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.
`collectible_revisions` (шаблон): `title text NOT NULL`, `category text NULL`, `description text NULL`, `total_expected int NULL CHECK (total_expected IS NULL OR total_expected >= 0)`.

### `media_assets`

`id uuid PK`, `object_key text UNIQUE NOT NULL`, `mime text NOT NULL`, `width int NULL`, `height int NULL`, `size_bytes bigint NOT NULL CHECK (size_bytes > 0)`, `sha256 text NOT NULL`, `author text NULL`, `license_note text NULL`, `source_url text NULL`, `created_at timestamptz NOT NULL`.

### `marker_media`

`id uuid PK`, `marker_id uuid FK → map_markers ON DELETE CASCADE NOT NULL`, `media_id uuid FK → media_assets ON DELETE RESTRICT NOT NULL`, `position int NOT NULL DEFAULT 0 CHECK (position >= 0)`, `caption text NULL`, `UNIQUE (marker_id, media_id)`.

## 8. Бесплатные награды: неизменяемые ревизии кампаний, правила, статусы

### 8.1 Идентичность и ревизии кампании

`reward_campaigns` (стабильная идентичность; на неё ссылаются история получений и claims):
`id uuid PK`, `slug text UNIQUE NOT NULL`, `kind enum('promo_code','giveaway','event_reward','login_bonus','twitch_drop','other') NOT NULL`, `created_at timestamptz NOT NULL`, `updated_at timestamptz NOT NULL`.

`reward_campaign_revisions` (append-only, шаблон ревизий +):

| Поле                      | Тип                                                    | Примечание                                                                               |
| ------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| id                        | uuid PK                                                |                                                                                          |
| campaign_id               | uuid FK → reward_campaigns ON DELETE RESTRICT NOT NULL | `UNIQUE (id, campaign_id)` — для составного FK из историй получений                      |
| revision_no               | int NOT NULL CHECK (revision_no >= 1)                  | `UNIQUE (campaign_id, revision_no)`                                                      |
| game_version_id           | uuid FK → game_versions ON DELETE RESTRICT NULL        |                                                                                          |
| title                     | text NOT NULL                                          |                                                                                          |
| description               | text NULL                                              |                                                                                          |
| starts_at / ends_at       | timestamptz NULL                                       | `CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)`                    |
| source_id                 | uuid NOT NULL FK → sources ON DELETE RESTRICT          | обязательный источник ревизии (см. §5.0; ручное наблюдение — `manual_owner_observation`) |
| confidence                | enum(...) NOT NULL DEFAULT 'unconfirmed'               |                                                                                          |
| verified_at / verified_by | timestamptz / uuid FK NULL                             |                                                                                          |
| change_summary            | text NULL                                              |                                                                                          |
| change_event_id           | uuid FK → change_events ON DELETE SET NULL NULL        |                                                                                          |
| published_at              | timestamptz NULL                                       |                                                                                          |
| is_current                | boolean NOT NULL DEFAULT true                          | частичный уникальный индекс `UNIQUE (campaign_id) WHERE is_current = true`               |
| created_by                | uuid FK → accounts ON DELETE SET NULL NULL             |                                                                                          |
| created_at                | timestamptz NOT NULL                                   |                                                                                          |

> **В ревизии нет колонки `status`.** Статус `expired`/`upcoming`/`active`/`revoked` **вычисляется по времени и событиям отзыва**, а не требует изменения неизменяемой ревизии (см. §8.5). Триггеры запрещают UPDATE содержимого и DELETE ревизии; `is_current` может переключаться только при создании новой ревизии.

`reward_campaign_revocations` (append-only, отзыв кампании):
`id uuid PK`, `campaign_id uuid FK → reward_campaigns ON DELETE RESTRICT NOT NULL`, `revoked_at timestamptz NOT NULL`, `reason text NULL`, `source_id uuid FK → sources ON DELETE SET NULL NULL`, `created_at timestamptz NOT NULL`. Индекс `(campaign_id, revoked_at)`.

### 8.2 Содержимое, привязанное к ревизии кампании (неизменяемые дочерние таблицы)

Все дочерние таблицы ссылаются на **`campaign_revision_id`** и неизменяемы (триггеры запрещают UPDATE/DELETE). Изменение условий/состава/промокода = новая ревизия кампании с новыми дочерними строками; старая ревизия сохраняет старые строки.

**`promo_codes`** (версионируются через ревизию кампании):

| Поле                 | Тип                                                            | Примечание |
| -------------------- | -------------------------------------------------------------- | ---------- |
| id                   | uuid PK                                                        |            |
| campaign_revision_id | uuid FK → reward_campaign_revisions ON DELETE CASCADE NOT NULL |            |
| code                 | text NOT NULL                                                  |            |
| code_normalized      | text NOT NULL                                                  |            |
| redeem_url           | text NULL                                                      |            |
| note                 | text NULL                                                      |            |
| created_at           | timestamptz NOT NULL                                           |            |

`UNIQUE (campaign_revision_id, code_normalized)`. Если промокод меняется — создаётся новая ревизия кампании с новой строкой `promo_codes`; старая ревизия продолжает отдавать старый код.

**`reward_items`** (состав награды; ссылка на конкретную ревизию предмета):
`id uuid PK`, `campaign_revision_id uuid FK → reward_campaign_revisions ON DELETE CASCADE NOT NULL`, `position int NOT NULL DEFAULT 0 CHECK (position >= 0)`, `reward_type enum('item','currency','reputation','experience','cosmetic','access','other') NOT NULL`, `item_revision_id uuid FK → item_revisions ON DELETE RESTRICT NULL` (конкретная ревизия предмета для исторической точности), `amount numeric NULL`, `note text NULL`, `created_at timestamptz NOT NULL`, `CHECK (reward_type <> 'item' OR item_revision_id IS NOT NULL)` (`reward_items_reward_type_item_chk`, миграция `0009`), `CHECK (reward_type = 'item' OR item_revision_id IS NULL)` (`reward_items_reward_type_non_item_chk`, миграция `0016_reward_items_type_revision_check`, T-608/T-801), индекс `(campaign_revision_id)`. Вместе CHECK задают двустороннее соответствие: при `reward_type = 'item'` поле `item_revision_id` обязательно, при любом другом типе — обязательно `NULL`.

**`reward_rules`** (правила получения; региональные правила вынесены в отдельную таблицу):

| Поле                 | Тип                                                                                                | Примечание                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| id                   | uuid PK                                                                                            |                                                                                                                  |
| campaign_revision_id | uuid FK → reward_campaign_revisions ON DELETE CASCADE NOT NULL                                     |                                                                                                                  |
| rule_type            | enum(`once_per_account`,`once_per_character`,`new_characters_only`,`event_participation`) NOT NULL | `region_allow`/`region_deny` и `min_level` в этой таблице отсутствуют                                            |
| params               | jsonb NOT NULL DEFAULT '{}'                                                                        | `new_characters_only`: `{"character_created_after":"YYYY-MM-DD"}`; `event_participation`: `{"event_code":"..."}` |
| description          | text NULL                                                                                          |                                                                                                                  |
| created_at           | timestamptz NOT NULL                                                                               |                                                                                                                  |

Индекс `(campaign_revision_id, rule_type)`. `min_level` исключён из v1 (нет проверяемого поля уровня персонажа и подтверждённого источника); при появлении — отдельный ADR с полем `characters.level` + `level_source_id`.

**`reward_region_rules`** (единственное место региональных правил):

| Поле                 | Тип                                                            | Примечание         |
| -------------------- | -------------------------------------------------------------- | ------------------ |
| id                   | uuid PK                                                        |                    |
| campaign_revision_id | uuid FK → reward_campaign_revisions ON DELETE CASCADE NOT NULL |                    |
| mode                 | enum(`allow`,`deny`) NOT NULL                                  |                    |
| country_code         | text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$')              | ISO 3166-1 alpha-2 |
| created_at           | timestamptz NOT NULL                                           |                    |

`UNIQUE (campaign_revision_id, mode, country_code)`, индекс `(campaign_revision_id)`.

**`character_event_participations`** (отдельный учёт участия в игровых событиях):
`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `event_code text NOT NULL`, `participated_at timestamptz NOT NULL`, `source_id uuid FK → sources ON DELETE SET NULL NULL`, `note text NULL`, `created_at timestamptz NOT NULL`, `UNIQUE (character_id, event_code)`, индекс `(event_code)`.

### 8.3 История получений (привязана к стабильной кампании)

**`account_reward_claims`**:

| Поле                                          | Тип                                                                  | Примечание                                           |
| --------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------- |
| id                                            | uuid PK                                                              |                                                      |
| account_id                                    | uuid FK → accounts ON DELETE CASCADE NOT NULL                        |                                                      |
| campaign_id                                   | uuid FK → reward_campaigns ON DELETE RESTRICT NOT NULL               | стабильная идентичность кампании                     |
| campaign_revision_id                          | uuid FK → reward_campaign_revisions ON DELETE RESTRICT NOT NULL      | ревизия, по условиям которой зафиксировано получение |
| status                                        | enum(`claimed`,`used`,`missed`,`skipped`) NOT NULL DEFAULT `claimed` |                                                      |
| claimed_at / used_at / missed_at / skipped_at | timestamptz NULL                                                     |                                                      |
| note                                          | text NULL                                                            |                                                      |
| created_at / updated_at                       | timestamptz NOT NULL                                                 |                                                      |

Ограничения:

- `UNIQUE (account_id, campaign_id)` — одна строка истории на пару (аккаунт, кампания); смена статуса происходит в этой же строке по допустимым переходам (§8.6).
- **Составной FK принадлежности ревизии кампании:** `FOREIGN KEY (campaign_revision_id, campaign_id) REFERENCES reward_campaign_revisions (id, campaign_id) ON DELETE RESTRICT` (опирается на `UNIQUE (id, campaign_id)` в `reward_campaign_revisions`). Ревизия кампании B не может быть записана в историю кампании A — БД отклонит вставку/обновление (ошибка FK `23503`). Отрицательный integration-тест обязателен (T-606).

**`character_reward_claims`**:
`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `campaign_id uuid FK → reward_campaigns ON DELETE RESTRICT NOT NULL`, `campaign_revision_id uuid FK → reward_campaign_revisions ON DELETE RESTRICT NOT NULL`, `status enum('claimed','used','missed','skipped') NOT NULL DEFAULT 'claimed'`, `claimed_at / used_at / missed_at / skipped_at timestamptz NULL`, `note text NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (character_id, campaign_id)`.
Ограничение: составной FK `(campaign_revision_id, campaign_id) → reward_campaign_revisions (id, campaign_id) ON DELETE RESTRICT` (аналогично `account_reward_claims`).

### 8.4 Комбинирование правил (единая семантика)

- **Все условия — логика AND:** кампания доступна, только если пройдены ВСЕ применимые правила (регион + каждое правило из `reward_rules`).
- **Регион (только `reward_region_rules`, без дублирования в `reward_rules`):**
  - deny-правила: если `account.region_code` входит в deny-список → отказ `region_denied`; **deny имеет приоритет над allow**;
  - allow-правила: если allow-список не пуст, регион аккаунта обязан быть не NULL и входить в allow-список; иначе отказ `region_denied` (несколько allow-строк — логика OR);
  - отсутствие региона (`region_code IS NULL`): при наличии allow-правил → отказ `region_missing`; при только deny-правилах или отсутствии региональных правил → регион не блокирует;
  - если региональных правил нет — ограничений по региону нет.
- **`once_per_account`:** строка `account_reward_claims` со статусом `claimed` или `used` → отказ `already_received_account` (награда не предлагается как доступная). Статус `skipped` не блокирует, но требует явного действия «вернуть награду» (переход `skipped → claimed`, если кампания ещё активна и остальные правила проходят); `missed` — терминальный (кампания уже истекла/отозвана).
- **`once_per_character`:** аналогично для `character_reward_claims` по конкретному персонажу; другой персонаж того же аккаунта может получить награду, если нет `once_per_account`.
- **`new_characters_only`:** `character.created_at >= params.character_created_after`; без контекста персонажа правило не проходит (`character_required`).
- **`event_participation`:** требуется строка `character_event_participations(character_id, event_code = params.event_code)`; иначе `event_not_participated`; без контекста персонажа — `character_required`.
- **Повторное получение:** вставка второй строки для той же пары (аккаунт/персонаж, кампания) запрещена `UNIQUE`; повторный вызов «получить» при `claimed`/`used` отклоняется (`already_received_*`); при `skipped` разрешён переход в `claimed`; при `missed` — отказ (терминальный статус).

### 8.5 Вычисляемый статус кампании (не хранится в ревизии)

Для ревизии `R` кампании `C` на момент `now()`:

1. `revoked` — если существует `reward_campaign_revocations` для `C` с `revoked_at <= now()`;
2. иначе `upcoming` — если `R.starts_at IS NOT NULL AND now() < R.starts_at`;
3. иначе `expired` — если `R.ends_at IS NOT NULL AND now() >= R.ends_at`;
4. иначе `active`.

`expired`/`upcoming`/`revoked` не записываются в `reward_campaign_revisions`; фоновое задание `promo_expiry` лишь переводит `claimed/skipped` в `missed` при истечении/отзыве и не изменяет ревизию.

### 8.6 Статусная машина получений (`claimed`/`used`/`missed`/`skipped`)

| Из             | В         | Кто/когда                    | Условия                                                           |
| -------------- | --------- | ---------------------------- | ----------------------------------------------------------------- |
| — (нет строки) | `claimed` | пользователь                 | `evaluateRewardEligibility = eligible`; выставляется `claimed_at` |
| — (нет строки) | `skipped` | пользователь                 | доступная кампания, пользователь отказался; `skipped_at`          |
| `skipped`      | `claimed` | пользователь                 | кампания всё ещё `active` и все правила проходят; `claimed_at`    |
| `claimed`      | `used`    | пользователь                 | награда активирована/использована; `used_at`                      |
| `claimed`      | `missed`  | фоновое задание/пользователь | `now() >= ends_at` или есть отзыв; `missed_at`                    |
| `skipped`      | `missed`  | фоновое задание              | `now() >= ends_at` или есть отзыв; `missed_at`                    |
| `used`         | —         | —                            | терминальный                                                      |
| `missed`       | —         | —                            | терминальный                                                      |

Запрещённые переходы (триггер БД): `used → *`, `missed → *`, `claimed → skipped`, `claimed → claimed`, `skipped → used`, `skipped → skipped`, любые переходы с `*_at`-метками в прошлое. Повторное получение при `once_per_account`/`once_per_character` отклоняется правилами §8.4 и `UNIQUE`-ограничениями.

## 9. Прогресс персонажа (изолирован)

> Термин `character_progress` не используется: прогресс хранится в таблицах ниже.

### `character_quest_status`

`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `quest_id uuid FK → quests ON DELETE RESTRICT NOT NULL`, `status enum('not_started','in_progress','done','skipped','blocked') NOT NULL DEFAULT 'not_started'`, `started_at timestamptz NULL`, `completed_at timestamptz NULL`, `note text NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (character_id, quest_id)`. Индекс `(character_id, status)`.

### `character_step_progress`

`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `step_id uuid FK → quest_steps ON DELETE RESTRICT NOT NULL`, `status enum('not_started','done','skipped') NOT NULL DEFAULT 'not_started'`, `completed_at timestamptz NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (character_id, step_id)`.

### `character_choices` (с сохранением конкретных редакций узла и варианта)

| Поле                        | Тип                                                             | Примечание                                                   |
| --------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------ |
| id                          | uuid PK                                                         |                                                              |
| playthrough_id              | uuid FK → playthroughs ON DELETE CASCADE NOT NULL               |                                                              |
| character_id                | uuid FK → characters ON DELETE CASCADE NOT NULL                 |                                                              |
| dialogue_node_id            | uuid FK → dialogue_nodes ON DELETE RESTRICT NOT NULL            | стабильная идентичность узла                                 |
| dialogue_node_revision_id   | uuid FK → dialogue_node_revisions ON DELETE RESTRICT NOT NULL   | **конкретная редакция узла**, доступная персонажу при выборе |
| dialogue_option_id          | uuid FK → dialogue_options ON DELETE RESTRICT NOT NULL          | стабильная идентичность варианта                             |
| dialogue_option_revision_id | uuid FK → dialogue_option_revisions ON DELETE RESTRICT NOT NULL | **конкретная редакция варианта**, выбранная персонажем       |
| game_version_id             | uuid FK → game_versions ON DELETE RESTRICT NULL                 | версия игры на момент выбора                                 |
| chosen_at                   | timestamptz NOT NULL                                            |                                                              |
| note                        | text NULL                                                       |                                                              |
| created_at                  | timestamptz NOT NULL                                            |                                                              |

Ограничения (историческая точность и согласованность):

- `UNIQUE (playthrough_id, dialogue_node_id)` — один выбор на узел в рамках прохождения;
- составной FK `(dialogue_option_id, dialogue_node_id) → dialogue_options(id, node_id)` — вариант принадлежит узлу;
- составной FK `(dialogue_option_revision_id, dialogue_option_id) → dialogue_option_revisions(id, option_id)` — выбранная редакция является ревизией именно этого варианта;
- составной FK `(dialogue_node_revision_id, dialogue_node_id) → dialogue_node_revisions(id, node_id)` — сохранённая редакция узла является ревизией именно этого узла;
- составной FK `(playthrough_id, character_id) → playthroughs(id, character_id)` — прохождение принадлежит тому же персонажу;
- индексы `(character_id)`, `(dialogue_node_id)`, `(dialogue_node_revision_id)`, `(dialogue_option_revision_id)`.

> Благодаря сохранённым `dialogue_node_revision_id` и `dialogue_option_revision_id` старые прохождения после патчей показывают исходный текст реплики/варианта и исходные последствия; выбор не «переезжает» на новую редакцию. Стабильные `dialogue_node_id`/`dialogue_option_id` используются для уникальности и логической привязки к узлу, а историческое содержание фиксируется ревизиями.

### `character_markers`

`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `marker_id uuid FK → map_markers ON DELETE RESTRICT NOT NULL`, `found boolean NOT NULL DEFAULT false`, `found_at timestamptz NULL`, `UNIQUE (character_id, marker_id)`.

### `character_collectibles`

`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `collectible_id uuid FK → collectibles ON DELETE RESTRICT NOT NULL`, `collected_count int NOT NULL DEFAULT 0 CHECK (collected_count >= 0)`, `completed_at timestamptz NULL`, `UNIQUE (character_id, collectible_id)`.

### `checklists` / `checklist_items` (строгий CHECK соответствия типа и FK)

`checklists`: `id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `guide_version_id uuid FK → guide_versions ON DELETE SET NULL NULL`, `scope enum('full','faction','collection','custom') NOT NULL`, `created_at timestamptz NOT NULL`.

`checklist_items`:

| Поле           | Тип                                                                              | Примечание |
| -------------- | -------------------------------------------------------------------------------- | ---------- |
| id             | uuid PK                                                                          |            |
| checklist_id   | uuid FK → checklists ON DELETE CASCADE NOT NULL                                  |            |
| item_type      | enum(`quest`,`quest_step`,`map_marker`,`collectible`,`reward_campaign`) NOT NULL |            |
| quest_id       | uuid FK → quests ON DELETE RESTRICT NULL                                         |            |
| step_id        | uuid FK → quest_steps ON DELETE RESTRICT NULL                                    |            |
| marker_id      | uuid FK → map_markers ON DELETE RESTRICT NULL                                    |            |
| collectible_id | uuid FK → collectibles ON DELETE RESTRICT NULL                                   |            |
| campaign_id    | uuid FK → reward_campaigns ON DELETE RESTRICT NULL                               |            |
| is_done        | boolean NOT NULL DEFAULT false                                                   |            |
| done_at        | timestamptz NULL                                                                 |            |
| position       | int NOT NULL CHECK (position >= 0)                                               |            |

**Точное SQL CHECK-ограничение:**

```sql
ALTER TABLE checklist_items
ADD CONSTRAINT checklist_items_type_ref_chk CHECK (
  (item_type = 'quest' AND quest_id IS NOT NULL
    AND num_nonnulls(step_id, marker_id, collectible_id, campaign_id) = 0)
  OR (item_type = 'quest_step' AND step_id IS NOT NULL
    AND num_nonnulls(quest_id, marker_id, collectible_id, campaign_id) = 0)
  OR (item_type = 'map_marker' AND marker_id IS NOT NULL
    AND num_nonnulls(quest_id, step_id, collectible_id, campaign_id) = 0)
  OR (item_type = 'collectible' AND collectible_id IS NOT NULL
    AND num_nonnulls(quest_id, step_id, marker_id, campaign_id) = 0)
  OR (item_type = 'reward_campaign' AND campaign_id IS NOT NULL
    AND num_nonnulls(quest_id, step_id, marker_id, collectible_id) = 0)
);
```

Частичные уникальные индексы: `(checklist_id, quest_id) WHERE quest_id IS NOT NULL`, `(checklist_id, step_id) WHERE step_id IS NOT NULL`, `(checklist_id, marker_id) WHERE marker_id IS NOT NULL`, `(checklist_id, collectible_id) WHERE collectible_id IS NOT NULL`, `(checklist_id, campaign_id) WHERE campaign_id IS NOT NULL`.

**Тесты на неверные комбинации (`checklist_items`):** `quest` + `step_id` → ошибка; `quest` + `quest_id`+`marker_id` → ошибка; `quest_step` + только `step_id` → OK; `quest_step` + `quest_id` → ошибка; `map_marker` + `collectible_id` → ошибка; `collectible` + `collectible_id` → OK; `reward_campaign` + `campaign_id` → OK; `reward_campaign` + `marker_id` → ошибка; любой тип без своей ссылки → ошибка.

## 10. Мониторинг, очередь и ревью

### `monitor_jobs`

`id uuid PK`, `source_id uuid FK → sources ON DELETE CASCADE NOT NULL`, `schedule_cron text NOT NULL`, `is_enabled boolean NOT NULL DEFAULT true`, `config jsonb NOT NULL DEFAULT '{}'`, `last_run_id uuid FK → job_runs ON DELETE SET NULL NULL`, `last_run_at timestamptz NULL`, `next_run_at timestamptz NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (source_id, schedule_cron)`.

### `job_runs` (единый журнал запусков фоновых задач)

`id uuid PK`, `job_type enum('source_monitor','change_detect','impact_analyze','backup','export','link_check','promo_expiry','other') NOT NULL`, `monitor_job_id uuid FK → monitor_jobs ON DELETE SET NULL NULL`, `queue_job_id text NULL`, `started_at timestamptz NOT NULL`, `finished_at timestamptz NULL`, `status enum('running','ok','error','skipped') NOT NULL DEFAULT 'running'`, `stats jsonb NOT NULL DEFAULT '{}'`, `error text NULL`, `created_at timestamptz NOT NULL`. Индексы `(job_type, started_at DESC)`, `(monitor_job_id, started_at DESC)`, `(status)`.

> **Реализация (T-108, миграция `0012_job_runs_monitor_jobs`):** оба ENUM (`job_type`, `job_run_status`), таблицы и индексы созданы в PostgreSQL; `monitor_jobs` — минимальная структура (без планировщика и адаптеров источников, это T-701). Циклическая связь `monitor_jobs.last_run_id → job_runs.id` и `job_runs.monitor_job_id → monitor_jobs.id` — обе `ON DELETE SET NULL`; `monitor_jobs.source_id → sources` — `ON DELETE CASCADE`; `UNIQUE (source_id, schedule_cron)`. Воркер пишет в `job_runs` по строке на каждую попытку pg-boss: `running` при старте (с реальным `queue_job_id` — идентификатором задания pg-boss), затем `ok`/`error` с `finished_at`, безопасными `stats` и ограниченным по длине очищенным `error` (без секретов и строк подключения); повторная доставка после ошибки создаёт новую строку с тем же `queue_job_id` и не перезаписывает историю.
>
> **Реализация (T-701):** `monitor_jobs` используется планировщиком (`schedule_cron`, `is_enabled`, `config` с `timezone`, `next_run_at`, `last_run_id`, `last_run_at`); расписания хранятся в `pgboss.schedule` с ключом `key = monitor_job_id` и синхронизируются из БД при старте воркера. Задание `source_monitor` пишет `job_runs` на каждую попытку (включая `skipped` для отключённых/неактивных/manual-источников и `duplicate` для повторной доставки того же `queueJobId`), обновляет `monitor_jobs.last_run_id`/`last_run_at` и `sources.last_checked_at`/`last_success_at`; при ошибке S3/БД успех не проставляется. Схема БД в T-701 не менялась, кроме `source_snapshots.idempotency_key` (миграция `0013`).

### `change_events`

`id uuid PK`, `source_id uuid FK → sources ON DELETE RESTRICT NOT NULL`, `snapshot_id uuid FK → source_snapshots ON DELETE RESTRICT NOT NULL`, `previous_snapshot_id uuid FK → source_snapshots ON DELETE RESTRICT NULL`, `severity enum('info','minor','major','critical') NOT NULL`, `summary text NOT NULL`, `diff jsonb NOT NULL DEFAULT '{}'`, `detected_at timestamptz NOT NULL`, `status enum('new','triaged','processed','ignored') NOT NULL DEFAULT 'new'`. Индексы `(source_id, detected_at DESC)`, `(status)`.

> **Реализация (T-702, миграция `0014_review_items`):** в `change_events` добавлен `UNIQUE (snapshot_id)` — индекс `change_events_snapshot_id_uq` (в `0001` таблица создана без него; аддитивное изменение, `0001` не редактировалась). Он гарантирует на уровне БД не более одного события на снапшот при повторной доставке и конкурентной обработке; вставка выполняется с `ON CONFLICT (snapshot_id) DO NOTHING`. Задание `change_detect` создаёт событие только при реальном изменении нормализованного текста относительно предыдущего снапшота того же источника в детерминированном порядке `(fetched_at, id)`; порядок гарантирован и при параллельном опросе: `source_monitor` держит разделяемую advisory-блокировку источника от момента до HTTP-запроса до коммита снапшота, а `change_detect` берёт эксклюзивную блокировку того же ключа (`stalcraft.source_order`) и дожидается завершения всех in-flight опросов источника; `fetched_at` остаётся фактическим временем получения ответа. Повторный `source_monitor` при существующем задании `change_detect` проверяет его состояние: `created`/`active`/`retry`/`completed` достаточно, терминально `failed` безопасно переставляется через `boss.retry` (идемпотентность обеспечивается уникальностью события на снапшот и `ON CONFLICT DO NOTHING` для `review_items`), `cancelled`/неизвестное состояние приводит к ошибке без сохранения снапшота (ручное восстановление задания). Первый снапшот — baseline без события; отсутствие `normalized_text` у предыдущего или текущего снапшота — `skipped` без события. `severity` в T-702 консервативно всегда `info` (фиксируется только факт изменения текста, игровой смысл не оценивается); `diff` — ограниченный структурированный JSON (`line-diff-v1`: потоковый дифф с ограниченной памятью, `changeType`, `summary`, `added`/`removed` с лимитами 200 фрагментов и 500 code points на фрагмент, `truncated` с причинами `max_fragments`/`max_fragment_chars`/`max_lcs_cells`/`max_lcs_lines`), без полного сырого ответа; `detected_at = source_snapshots.fetched_at`.

### `review_items` (типизированные FK + CHECK ровно одной привязки)

`id uuid PK`, `change_event_id uuid FK → change_events ON DELETE SET NULL NULL`, `reason text NOT NULL`, `status enum('open','in_progress','resolved','rejected') NOT NULL DEFAULT 'open'`, `assigned_to uuid FK → accounts ON DELETE SET NULL NULL`, `resolution_note text NULL`, `created_at timestamptz NOT NULL`, `resolved_at timestamptz NULL`, nullable FK-колонки: `claim_id → claims`, `quest_id → quests`, `quest_step_id → quest_steps`, `quest_edge_id → quest_edges`, `step_condition_id → step_conditions`, `dialogue_option_id → dialogue_options`, `guide_id → guides`, `map_marker_id → map_markers`, `reward_campaign_id → reward_campaigns`, `CHECK (num_nonnulls(claim_id, quest_id, quest_step_id, quest_edge_id, step_condition_id, dialogue_option_id, guide_id, map_marker_id, reward_campaign_id) = 1)`. Индексы по FK и `(status)`.

> **Реализация (T-702, миграция `0014_review_items`):** таблица создана с ENUM `review_item_status` (`open`, `in_progress`, `resolved`, `rejected`), CHECK `review_items_exactly_one_subject_chk` (`num_nonnulls(...9...) = 1`), индексами `review_items_change_event_idx`, `review_items_assigned_to_idx`, `review_items_status_idx` и 9 частичными уникальными индексами `review_items_<entity>_event_uq` на `(<entity>_id, change_event_id) WHERE <entity>_id IS NOT NULL` (БД-гарантия отсутствия дублей на пару «событие + сущность»; они также обслуживают FK-поиски).
>
> **Правила удаления (решение по противоречию модели данных):** `change_event_id → change_events` и `assigned_to → accounts` — `ON DELETE SET NULL` согласно описанию выше. Для 9 типизированных FK выбрано `ON DELETE CASCADE`, а не `SET NULL`: CHECK `num_nonnulls(...) = 1` запрещает состояние «все NULL», поэтому `SET NULL` при удалении сущности нарушил бы CHECK и сделал удаление сущности невозможным; при `CASCADE` задача ревью удаляется вместе со своим предметом. down-SQL: `DROP INDEX IF EXISTS "change_events_snapshot_id_uq"; DROP TABLE IF EXISTS "review_items"; DROP TYPE IF EXISTS "review_item_status";`.
>
> **Объём T-702:** `review_items` создаются только для claims, реально связанных с изменённым источником через `claim_sources` (одна задача на claim, `change_event_id` = созданное событие, `reason` с кодом источника и счётчиками строк, `status = 'open'`, `claim_id`); массовая пометка `needs_review`/новые ревизии — T-703.
>
> **Реализация T-703 (миграция `0015_impact_analysis`):** добавлены nullable `resolution_revision_type revision_kind` и `resolution_revision_id uuid` с CHECK `review_items_resolution_revision_chk` (`(resolution_revision_type IS NULL) = (resolution_revision_id IS NULL)` — обе колонки либо заданы, либо NULL). Полиморфная привязка к созданной ревизии не имеет FK (ревизии лежат в 14 разных таблицах); существование ревизии и её строгое соответствие предмету задачи проверяет доменный сервис `review-workflow` (`getReviewItem`, `startReviewItem`, `resolveReviewItem`, `rejectReviewItem`): конкретная сущность — тот же тип ревизии и тот же стабильный entity ID; claim — тот же тип и та же логическая сущность, что у единственной типизированной revision-ссылки claim (12 вариантов); guide — только `guide_version` того же `guide_id`; несовпадение — `invalid_resolution_revision`, отсутствующая ревизия — `revision_not_found`. `resolution_note` обязателен при `resolved`/`rejected`; `resolved` не подтверждает claim и не публикует гайд автоматически; `review_items` не удаляются.

### `impact_analyses` (T-703)

`id uuid PK`, `change_event_id uuid UNIQUE FK → change_events ON DELETE CASCADE NOT NULL`, `source_id uuid FK → sources ON DELETE RESTRICT NOT NULL`, `snapshot_id uuid FK → source_snapshots ON DELETE RESTRICT NULL`, счётчики (`linked_claims`, `claims_marked`, `claims_already_needs_review`, `entities_recorded`, `guides_flagged`, `guide_versions_flagged`, `review_items_created`, `review_items_existing`, `impact_items`), `analyzed_at timestamptz NOT NULL`, `created_at timestamptz NOT NULL`. Одна строка на `change_event` (повторный анализ → `duplicate` без новых записей).

### `impact_items` (T-703)

`id uuid PK`, `change_event_id uuid FK → change_events ON DELETE CASCADE NOT NULL`, `analysis_id uuid FK → impact_analyses ON DELETE CASCADE NOT NULL`, `subject_type impact_subject_type NOT NULL`, `subject_id uuid NOT NULL`, `claim_id uuid FK → claims ON DELETE SET NULL NULL`, `reason text NOT NULL`, `result impact_outcome NOT NULL`, `analyzed_at timestamptz NOT NULL`; `UNIQUE (change_event_id, subject_type, subject_id)`, индексы по `change_event_id`, `analysis_id`, `subject_type/subject_id`, `claim_id`. Хранит результат анализа по каждому объекту: причину, событие, исходную сущность (для сущностей — `claim_id` первого затронутого claim), время анализа, результат (`needs_review` для claims/гайдов, `recorded` для сущностей).

### `impact_item_review_items` (T-703)

`id uuid PK`, `impact_item_id uuid FK → impact_items ON DELETE CASCADE NOT NULL`, `review_item_id uuid FK → review_items ON DELETE CASCADE NOT NULL`, `created_at timestamptz NOT NULL`; `UNIQUE (impact_item_id, review_item_id)`. Связь результатов анализа с задачами ревью (включая переиспользованные существующие).

## 11. Аудит, бэкапы, экспорт

### `audit_log` (append-only; T-203, миграция `0020_audit_log`)

`id uuid PK DEFAULT uuidv7()`, `actor_account_id uuid FK → accounts ON DELETE SET NULL NULL`, `action text NOT NULL`, `entity_type text NOT NULL`, `entity_id uuid NULL`, `before jsonb NULL`, `after jsonb NULL`, `request_id text NULL`, `created_at timestamptz NOT NULL`. Индекс `audit_log_entity_created_idx (entity_type, entity_id, created_at DESC NULLS LAST)`. Триггер `audit_log_append_only_trg` (BEFORE UPDATE OR DELETE → `prevent_mutation_append_only()` из `0009`): только INSERT. T-203 пишет `action = claim.reviewed`, `entity_type = claim`, `entity_id = claims.id`, безопасные `before`/`after`, `actor_account_id` = владелец, `request_id` пока `null`.

### `backup_runs` (T-802, миграция `0017_backup_runs`)

`id uuid PK`, `backup_type enum('db_full','db_incremental','storage_manifest','user_export','verify_restore') NOT NULL`, `job_run_id uuid FK → job_runs ON DELETE SET NULL NULL`, `started_at timestamptz NOT NULL`, `finished_at timestamptz NULL`, `status enum('running','ok','error') NOT NULL DEFAULT 'running'`, `object_key text NULL`, `size_bytes bigint NULL`, `checksum text NULL`, `note text NULL`; индексы `(backup_type, started_at DESC)` и `(status)`. Строка создаётся со статусом `running` до начала операции и переводится в `ok`/`error` с `finished_at`; `object_key`/`size_bytes`/`checksum` указывают на артефакт в S3 (`backups/db/...` для `db_full`, `backups/storage/<runId>/manifest.json` для `storage_manifest`, дамп БД для `verify_restore`), `note` содержит только безопасную сводку или санитизированную ошибку (без секретов и connection string). Для `verify_restore` запись создаётся только при успешном восстановлении в изолированную временную БД и проверке целостности; при ошибке — статус `error`.

### `export_jobs`

`id uuid PK`, `account_id uuid FK → accounts ON DELETE CASCADE NOT NULL`, `character_id uuid FK → characters ON DELETE CASCADE NULL`, `format enum('json') NOT NULL DEFAULT 'json'`, `status enum('queued','running','done','error') NOT NULL DEFAULT 'queued'`, `object_key text NULL`, `expires_at timestamptz NULL`, `created_at timestamptz NOT NULL`.

## 12. Сводка ограничений целостности и приёмочных проверок БД

1. **`guide_version_items`:** строгий CHECK соответствия `item_type` конкретному FK: для `note` — все FK NULL и `note IS NOT NULL`; для остальных — соответствующий единственный FK NOT NULL, прочие FK NULL и `note IS NULL` (§6) + положительные/отрицательные тесты (P1–P7, N1–N13).
2. **`checklist_items`:** строгий CHECK соответствия `item_type` конкретному FK (§9) + тесты неверных комбинаций.
3. **`claims`:** `CHECK (num_nonnulls(12 revision FK) = 1)`; статус выше `unconfirmed` невозможен без `claim_sources`; `item_revision_id` и `faction_revision_id` включены.
4. **`claim_sources`:** составной FK `(snapshot_id, source_id) → source_snapshots(id, source_id)`; несколько доказательств одного источника допускаются; триггер только INSERT.
5. **Кампании наград:** содержимое (`promo_codes`, `reward_items`, `reward_rules`, `reward_region_rules`) привязано к неизменяемой `reward_campaign_revisions`; `reward_campaign_revocations` append-only; статус кампании вычисляется, не хранится; `account_reward_claims`/`character_reward_claims` ссылаются на стабильный `campaign_id` + `campaign_revision_id` с составным FK `(campaign_revision_id, campaign_id) → reward_campaign_revisions(id, campaign_id)`; статусная машина §8.6 обеспечивается триггером.
6. **Региональные правила:** только `reward_region_rules` (`allow`/`deny`), deny > allow, отсутствие региона при allow-списке → отказ; все правила — AND.
7. **Полнота ревизий:** `quest_revisions`, `quest_step_revisions`, `quest_edge_revisions`, `step_condition_revisions`, `step_reward_revisions`, `dialogue_node_revisions`, `dialogue_option_revisions`, `choice_consequence_revisions`, `map_marker_revisions`, `collectible_revisions`, `item_revisions`, `faction_revisions`, `reward_campaign_revisions`; каждая ревизия имеет **`source_id NOT NULL` + `ON DELETE RESTRICT`** (ручные наблюдения — seed `manual_owner_observation`), `created_at`, `change_event_id`, `change_summary`; триггеры append-only + частичный уникальный индекс `is_current`; происхождение ревизии неизменяемо (включая `source_id`).
8. **Гайды:** `guide_versions.content_snapshot` + `content_hash` неизменяемы для `published`; `guide_version_items` ссылаются только на ревизии; триггеры запрещают UPDATE/DELETE.
9. **Историческая точность ссылок:** `step_reward_revisions.item_revision_id`, `choice_consequence_revisions.target_*_revision_id`, `reward_items.item_revision_id`, `character_choices.dialogue_node_revision_id`/`dialogue_option_revision_id` — конкретные ревизии; намеренно стабильные ссылки перечислены в §5.1.
10. **Все FK** имеют явный `ON DELETE`; **все таблицы** имеют `id uuid PRIMARY KEY`; составных PK нет.
11. **Миграции:** только Drizzle-миграции с ревью; перед применением в проде — автоматический снапшот (`ARCHITECTURE.md` §13).
12. **`auth_login_attempts` (T-103, ADR-0034):** операционный журнал неудачных попыток входа для rate limit в PostgreSQL; не содержит игровых данных и не ссылается на игровые таблицы.
13. **`job_runs` / `monitor_jobs` (T-108; индекс `job_runs_started_at_id_idx` — T-804, миграция `0018_job_runs_started_at_id_index`):** `job_runs` — единый журнал запусков фоновых задач (статусы `running`/`ok`/`error`/`skipped`, `stats jsonb NOT NULL DEFAULT '{}'`, nullable `error`, индексы `(job_type, started_at DESC)`, `(monitor_job_id, started_at DESC)`, `(status)`, `(started_at DESC, id DESC)`); `monitor_jobs` — минимальная конфигурация мониторинга источников с `UNIQUE (source_id, schedule_cron)`. Удаление источника каскадно удаляет его `monitor_jobs`; удаление `job_runs`/`monitor_jobs` обнуляет ссылки (`ON DELETE SET NULL`). `job_runs.queue_job_id` хранит идентификатор задания pg-boss (без FK: служебные таблицы pg-boss находятся в отдельной схеме `pgboss`). Индекс `(started_at DESC, id DESC)` добавлен по результатам нагрузочного тестирования T-804: без него список `/api/monitoring/job-runs` (сортировка `started_at DESC, id DESC` и глубокий `OFFSET`) выполнял Seq Scan + внешнюю сортировку; down-SQL удаляет индекс.
14. **`source_snapshots.idempotency_key` (T-701, миграция `0013_source_snapshot_idempotency`):** `NOT NULL` + `UNIQUE (idempotency_key)`; ключ логического опроса `source_monitor:<monitorJobId>:<queueJobId>`; вставка с `ON CONFLICT (idempotency_key) DO NOTHING` гарантирует отсутствие дублей при повторной доставке и конкурентных попытках; снимки остаются append-only (UPDATE/DELETE запрещены триггером); down-SQL удаляет ограничение и колонку.
15. **`review_items` и `change_events_snapshot_id_uq` (T-702, миграция `0014_review_items`):** `review_items` — 9 nullable типизированных FK + CHECK `num_nonnulls(...9...) = 1` (ровно одна привязка), `change_event_id`/`assigned_to` — `ON DELETE SET NULL`, 9 типизированных FK — `ON DELETE CASCADE` (CHECK не допускает все NULL, поэтому `SET NULL` невозможен); частичные уникальные индексы `(entity_id, change_event_id) WHERE entity_id IS NOT NULL` исключают дубли на пару «событие + сущность»; `change_events(snapshot_id)` уникален (`change_events_snapshot_id_uq`) — не более одного события на снапшот; down-SQL удаляет индекс, таблицу и ENUM `review_item_status`.
16. **Impact Analyzer, `needs_review` и ревизии (T-703, миграция `0015_impact_analysis`):** `claims.needs_review` (`DEFAULT false`) + причина/событие/время + аудит в `claim_history`; `guide_versions.source_id NOT NULL` (`RESTRICT`) + `change_event_id`/`created_by` (`SET NULL`) с неизменяемостью в триггере; `review_items.resolution_revision_type`/`resolution_revision_id` с парным CHECK; таблицы `impact_analyses` (`UNIQUE change_event_id`), `impact_items` (`UNIQUE (change_event_id, subject_type, subject_id)`), `impact_item_review_items`; ENUM `impact_subject_type`, `impact_outcome`, `revision_kind`; старые ревизии и `content_snapshot` не изменяются, ревизия/черновик создаются только из подтверждённого контента (`content_hash` сверяется с `content_snapshot`); триггер запрещает удаление любой когда-либо опубликованной версии гайда (`published_at IS NOT NULL`/`status = 'published'`) при любом текущем статусе; down-SQL восстанавливает прежнюю функцию триггера и удаляет новые объекты.
17. **`reward_items` — двусторонний CHECK (T-608, T-801, миграция `0016_reward_items_type_revision_check`):** `reward_items_reward_type_item_chk` (`0009`: `reward_type <> 'item' OR item_revision_id IS NOT NULL`) и `reward_items_reward_type_non_item_chk` (`0016`: `reward_type = 'item' OR item_revision_id IS NULL`) вместе гарантируют, что `item_revision_id` задан ровно для `reward_type = 'item'` и равен `NULL` для остальных типов; down-SQL удаляет CHECK `0016`. T-307: типизированная матрица и CHECK `choice_consequence_revisions_target_matrix_chk` добавлены в implementation PR #54 через миграцию `0029_choice_consequence_target_matrix`; see §5 и ADR-0036.
18. **`backup_runs` (T-802, миграция `0017_backup_runs`):** ENUM `backup_type` (5 значений) и `backup_run_status` (`running`/`ok`/`error`), таблица `backup_runs` с `job_run_id → job_runs ON DELETE SET NULL`, `size_bytes bigint`, `checksum` (SHA-256 артефакта) и индексами `(backup_type, started_at DESC)`, `(status)`; каждый запуск бэкапа/проверки пишет строку `backup_runs`, запуск через очередь дополнительно — `job_runs` (`job_type = 'backup'`). `backup-verify` (`verify_restore`) ищет последний успешный `db_full` и `storage_manifest`, сверяет размер и SHA-256 артефактов, восстанавливает дамп в новую временную БД `stalcraft_restore_<12 hex>` (с проверкой строк/контрольных сумм всех таблиц и счётчиков объектов схемы и обязательным удалением временной БД) и проверяет все копии S3-манифеста. Down-SQL удаляет индексы, таблицу и оба ENUM; `0000–0016` не изменялись.
19. **Индекс списка `job_runs` (T-804, миграция `0018_job_runs_started_at_id_index`):** `job_runs_started_at_id_idx` на `(started_at DESC, id DESC)` — только аддитивный индекс без изменения таблиц/данных/бизнес-логики; обоснован `EXPLAIN (ANALYZE, BUFFERS)` нагрузочного теста (см. `docs/PERFORMANCE.md`). Карта (`map_*`) в T-804 не индексировалась: schema-level бенчмарк эталонного SQL уложился в бюджет без новых индексов. Down-SQL: `DROP INDEX IF EXISTS "job_runs_started_at_id_idx"`; `0000–0017` не изменялись.
20. **`audit_log` (T-203, миграция `0020_audit_log`):** таблица `audit_log` (`id uuid PK DEFAULT uuidv7()`, `actor_account_id uuid NULL FK → accounts ON DELETE SET NULL`, `action`, `entity_type`, `entity_id uuid NULL`, `before jsonb NULL`, `after jsonb NULL`, `request_id text NULL`, `created_at timestamptz NOT NULL`), индекс `audit_log_entity_created_idx (entity_type, entity_id, created_at DESC NULLS LAST)`, append-only триггер `audit_log_append_only_trg` (переиспользует `prevent_mutation_append_only()` из `0009`; UPDATE/DELETE → `23514`). Down-SQL `drizzle/down/0020_audit_log.down.sql` удаляет триггер и таблицу, функция `0009` сохраняется; `0000–0019` не изменялись. `EXPECTED_TABLE_COUNT` = 68, `EXPECTED_MIGRATION_COUNT` = 21.

### T-206 — EXBO item source provenance (migration 0024)

Таблица `item_revisions` дополнена nullable-полями `external_id`, `realm`, `category`, `source_path`, `upstream_commit_sha` и `source_payload` (JSONB). Они сохраняют opaque ID и realm источника, исходную категорию/путь GitHub, commit SHA и полный проверенный JSON карточки. Поля допускают NULL для исторических и вручную созданных ревизий. CHECK ограничивает realm значениями `global`/`ru`, а commit SHA — lowercase hex из 40 символов. Down-SQL удаляет только новые поля и CHECK-ограничения; существующие ревизии не переписываются.

### T-206 — EXBO item source provenance and protected seed (migrations 0022–0025)

- `0022_seed_stalzone_item_database`: inserts `stalzone_item_database_github` as `official_site`, tier 0, with the reviewed GitHub metadata endpoint and bounded HTTP fetch config. The seed starts with `is_active=false`; no `source_snapshots` or `monitor_jobs` rows are created.
- `0023_item_import_runs`: adds durable owner-scoped import preview runs and the `item_import` job type. The enum value remains after down migration because PostgreSQL does not safely remove committed enum labels.
- `0024_exbo_item_revision_source_metadata`: adds nullable `external_id`, `realm`, `category`, `source_path`, `upstream_commit_sha`, and `source_payload` JSONB fields to `item_revisions`, with realm and commit SHA CHECK constraints. Existing/human-authored rows remain valid.
- `0025_protect_exbo_item_source`: installs `sources_protect_exbo_item_source_trg` and `protect_exbo_item_source()`. An UPDATE to the EXBO seed is rejected with SQLSTATE `23514` if it attempts to activate the source, change the fixed commit API URL, source type, tier, or reviewed fetch config. The source service and UI also mark it protected. Physical deletion is covered by the existing source no-delete trigger.
- Rollback order is `0025` → `0024` → `0023` → `0022`. Migration test expectations: **71 public tables, 26 migrations**. No new public table is added by migrations 0024–0025.
