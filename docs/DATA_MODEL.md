# DATA MODEL — структура базы данных и модель игровых сущностей

> Статус: **ревизия 2 (после независимого ревью PR #1)** — предложение (этап 0). СУБД — PostgreSQL 18, доступ через Drizzle ORM. Точные типы и индексы фиксируются в миграциях этапа 1.
>
> **Конвенция ID (исправлено):** у **каждой** таблицы есть первичный ключ `id uuid PRIMARY KEY` (UUID v7, генерируется приложением/БД). Составных первичных ключей нет нигде. Естественные уникальности связующих таблиц оформляются ограничениями `UNIQUE (...)` поверх `id`. Это устраняет прежнее противоречие «UUID id у всех таблиц» ↔ «составные PK у связующих таблиц».
>
> **Конвенция ссылок (исправлено):** полиморфные `subject_id`/`target_id`/`item_id` без внешних ключей запрещены. Вместо них — типизированные nullable-колонки внешних ключей + `CHECK` «ровно одна не NULL» (там, где ссылка может быть на разные сущности), либо отдельные типизированные FK-колонки. Все ссылки обеспечены внешними ключами.

## 1. Принципы моделирования

1. **Контент ≠ прогресс.** Игровые данные (задания, диалоги, маркеры, гайды) версионируются и принадлежат проекту; прогресс принадлежит конкретному персонажу.
2. **Историческая неизменяемость.** Контентные сущности имеют стабильную идентичность (`id`) и неизменяемые ревизии (`*_revisions`, append-only). Версия гайда хранит полный неизменяемый снимок `content_snapshot` и ссылки на конкретные ревизии. Изменение сущности после патча создаёт новую ревизию и не меняет старые ревизии и опубликованные снимки гайдов.
3. **Всё игровое — через доказательства (claims).** Игровые факты подтверждаются записями `claims` с типизированной привязкой к ревизии/сущности; доказательства — в `claim_sources` (несколько доказательств одного источника допускаются).
4. **Изоляция персонажа.** Таблицы прогресса имеют обязательный `character_id`; уникальные ключи включают его.
5. **Мягкое удаление.** Контентные таблицы — `archived_at`; физическое удаление запрещено (кроме каскада при окончательном удалении аккаунта/персонажа владельцем).

## 2. Аккаунт и доступ (MVP: один владелец)

### `accounts`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| email | citext UNIQUE NOT NULL | |
| password_hash | text NULL | Argon2id; null при входе только по Passkey |
| display_name | text NOT NULL | |
| region_code | text NULL | ISO 3166-1 alpha-2; используется для региональных ограничений наград |
| is_active | boolean NOT NULL DEFAULT true | |
| last_login_at | timestamptz NULL | |
| created_at / updated_at | timestamptz NOT NULL | |

> Ролей и публичных флагов в v1 нет (один владелец, приватный доступ). Гостевой просмотр — будущий ADR; при внедрении добавится отдельная таблица/настройка, а не «размазанные» по схеме роли.

### `sessions`
`id uuid PK`, `account_id uuid FK → accounts ON DELETE CASCADE`, `token_hash text UNIQUE NOT NULL`, `expires_at timestamptz NOT NULL`, `ip text NULL`, `user_agent text NULL`, `created_at timestamptz NOT NULL`. Индекс `(account_id)`, `(expires_at)`.

### `app_settings` (singleton-настройки)
`id uuid PK`, `key text UNIQUE NOT NULL`, `value jsonb NOT NULL`, `updated_at timestamptz NOT NULL`. Пример будущего флага: `public_readonly_enabled` (по умолчанию `false`).

## 3. Персонажи и фракционные ветки

### `factions` (справочник; наполняется после проверки источников)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| code | text UNIQUE NOT NULL | `zarya`, `rubezh`, `zavet`, `mercenaries` — коды фиксируются после утверждения |
| name | text NOT NULL | отображаемое название (из проверенного источника) |
| side | enum(`stalker`,`bandit`,`neutral`) NULL | принадлежность к стороне — **требует проверки по источникам**; допускает `neutral`/уточнение |
| description | text NULL | |
| sort_order | int NOT NULL DEFAULT 0 | |
| created_at / updated_at | timestamptz NOT NULL | |

> Состав «4 фракционные ветки: Заря, Рубеж, Завет, Наёмники» взят из брифа владельца. Привязка к сторонам в документации не утверждается как игровой факт и заполняется только по проверенным источникам (`SOURCES.md`).

### `characters`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| account_id | uuid FK → accounts ON DELETE CASCADE NOT NULL | |
| name | text NOT NULL | имя персонажа |
| side | enum(`stalker`,`bandit`) NOT NULL | сторона |
| notes | text NULL | |
| is_archived | boolean NOT NULL DEFAULT false | мягкое удаление |
| created_at / updated_at | timestamptz NOT NULL | |

Индексы: `(account_id, is_archived)`, `UNIQUE (account_id, lower(name)) WHERE is_archived = false` (опционально — имена не обязаны быть уникальными; правило уточняется на этапе 4).

> **Исправлено:** `faction_id` удалён из `characters`. Единственный источник истины о текущей фракции — `character_factions` (частичный уникальный индекс на `is_current`), что устраняет рассинхронизацию между `characters.faction_id` и историей.

### `character_factions` (история выбора/смены ветки)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| character_id | uuid FK → characters ON DELETE CASCADE NOT NULL | |
| faction_id | uuid FK → factions ON DELETE RESTRICT NOT NULL | |
| selected_at | timestamptz NOT NULL | |
| locked_at | timestamptz NULL | когда выбор зафиксирован |
| is_current | boolean NOT NULL DEFAULT true | |
| note | text NULL | |

Ограничения: `UNIQUE (character_id, faction_id, selected_at)`; частичный уникальный индекс `UNIQUE (character_id) WHERE is_current = true` (у персонажа не более одной текущей фракции); индекс `(faction_id)`.

### `playthroughs` (прохождение персонажа — контекст выборов)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| character_id | uuid FK → characters ON DELETE CASCADE NOT NULL | |
| guide_version_id | uuid FK → guide_versions ON DELETE SET NULL NULL | по какому гайду идёт прохождение |
| title | text NOT NULL | |
| started_at | timestamptz NOT NULL | |
| finished_at | timestamptz NULL | |
| is_active | boolean NOT NULL DEFAULT true | |

Ограничения: `UNIQUE (id, character_id)` (для составного FK из `character_choices`); частичный уникальный индекс `UNIQUE (character_id) WHERE is_active = true`; индекс `(character_id)`.

## 4. Источники, доказательства и достоверность

### `sources`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| code | text UNIQUE NOT NULL | напр. `official-news` |
| title | text NOT NULL | |
| url | text NOT NULL | основной URL |
| source_type | enum(`official_site`,`official_news`,`official_social`,`patch_notes`,`wiki`,`community_guide`,`video`,`other`) NOT NULL | |
| tier | smallint NOT NULL CHECK (tier BETWEEN 0 AND 4) | см. ARCHITECTURE §5 |
| license_note | text NULL | условия использования/цитирования |
| fetch_config | jsonb NOT NULL DEFAULT '{}' | селекторы, частота, заголовки, лимиты |
| is_active | boolean NOT NULL DEFAULT true | |
| last_checked_at / last_success_at | timestamptz NULL | |
| created_at / updated_at | timestamptz NOT NULL | |

### `source_snapshots` (append-only)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| source_id | uuid FK → sources ON DELETE RESTRICT NOT NULL | |
| fetched_at | timestamptz NOT NULL | |
| url | text NOT NULL | фактический URL запроса |
| http_status | int NOT NULL | |
| content_hash | text NOT NULL | SHA-256 нормализованного содержимого |
| raw_object_key | text NOT NULL | ключ в S3 (сырой ответ) |
| normalized_text | text NULL | извлечённый текст для диффа |
| diff_from_previous | jsonb NULL | сводка отличий |
| created_at | timestamptz NOT NULL | |

Индексы: `(source_id, fetched_at DESC)`, `(content_hash)`. Триггер: только INSERT.

### `claims` (утверждения с типизированной привязкой)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| claim_key | text NOT NULL | ключ факта, напр. `reward.items` |
| value | jsonb NOT NULL | значение факта |
| confidence | enum(`verified_official`,`verified_multi`,`community`,`unconfirmed`,`disputed`,`outdated`) NOT NULL DEFAULT 'unconfirmed' | |
| verified_at | timestamptz NULL | |
| verified_by | uuid FK → accounts ON DELETE SET NULL NULL | |
| game_version_id | uuid FK → game_versions ON DELETE RESTRICT NULL | |
| notes | text NULL | |
| quest_revision_id | uuid FK → quest_revisions ON DELETE RESTRICT NULL | типизированные привязки (ровно одна) |
| quest_step_revision_id | uuid FK → quest_step_revisions ON DELETE RESTRICT NULL | |
| dialogue_option_revision_id | uuid FK → dialogue_option_revisions ON DELETE RESTRICT NULL | |
| choice_consequence_revision_id | uuid FK → choice_consequence_revisions ON DELETE RESTRICT NULL | |
| step_reward_revision_id | uuid FK → step_reward_revisions ON DELETE RESTRICT NULL | |
| map_marker_revision_id | uuid FK → map_marker_revisions ON DELETE RESTRICT NULL | |
| collectible_revision_id | uuid FK → collectible_revisions ON DELETE RESTRICT NULL | |
| reward_campaign_revision_id | uuid FK → reward_campaign_revisions ON DELETE RESTRICT NULL | |
| created_at / updated_at | timestamptz NOT NULL | |

Ограничения:
- `CHECK (num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id, choice_consequence_revision_id, step_reward_revision_id, map_marker_revision_id, collectible_revision_id, reward_campaign_revision_id) = 1)` — ровно одна привязка.
- Индексы по каждой FK-колонке; индекс `(confidence)`.
- Правило приложения: `confidence` выше `unconfirmed` невозможен без хотя бы одной записи `claim_sources` (проверяется сервисом + data-quality тестом).

### `claim_sources` (доказательства; несколько на один источник допускаются)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| claim_id | uuid FK → claims ON DELETE CASCADE NOT NULL | |
| source_id | uuid FK → sources ON DELETE RESTRICT NOT NULL | |
| snapshot_id | uuid FK → source_snapshots ON DELETE RESTRICT NULL | |
| url | text NOT NULL | конкретная ссылка на фрагмент |
| quote | text NULL | цитата/фрагмент |
| locator | text NULL | якорь/таймкод/селектор |
| seen_at | timestamptz NOT NULL | |

Ограничения: **нет** уникальности `(claim_id, source_id)` — один источник может подтверждать утверждение несколькими фрагментами/снимками; индекс `(claim_id, source_id)`; `UNIQUE (claim_id, source_id, snapshot_id, md5(coalesce(url,'') || '|' || coalesce(quote,'')))` не вводится (допустимы повторы при перепроверке), вместо этого индекс для выборки. Триггер: только INSERT (исправления — новой строкой).

### `claim_history` (append-only)
`id uuid PK`, `claim_id uuid FK → claims ON DELETE CASCADE NOT NULL`, `old_value jsonb NULL`, `new_value jsonb NULL`, `old_confidence enum NULL`, `new_confidence enum NULL`, `reason text NULL`, `changed_by uuid FK → accounts ON DELETE SET NULL NULL`, `change_event_id uuid FK → change_events ON DELETE SET NULL NULL`, `created_at timestamptz NOT NULL`. Индекс `(claim_id, created_at)`.

## 5. Игровые сущности: идентичность + неизменяемые ревизии

**Общий шаблон для всех версионируемых сущностей:**
- базовая таблица идентичности: `id uuid PK`, стабильные ключи/связи, `created_at`, `archived_at NULL`;
- таблица ревизий: `id uuid PK`, `<entity>_id uuid FK NOT NULL`, `revision_no int NOT NULL`, `game_version_id uuid FK → game_versions NULL`, поля содержимого, `confidence`, `verified_at NULL`, `verified_by uuid FK → accounts NULL`, `change_summary text NULL`, `change_event_id uuid FK → change_events NULL`, `created_by uuid FK → accounts NULL`, `created_at timestamptz NOT NULL`, `UNIQUE (<entity>_id, revision_no)`, частичный уникальный индекс `UNIQUE (<entity>_id) WHERE is_current = true`, `is_current boolean NOT NULL DEFAULT true`;
- триггеры: `BEFORE UPDATE/DELETE` на таблицах ревизий запрещают изменение содержимого и удаление строк; допускается только перевод `is_current` (снятие флага при создании новой ревизии в той же транзакции);
- «текущее состояние» = ревизия с `is_current = true`.

### `game_versions`
`id uuid PK`, `label text UNIQUE NOT NULL`, `released_at date NULL`, `source_id uuid FK → sources ON DELETE SET NULL NULL`, `notes text NULL`, `is_current boolean NOT NULL DEFAULT false`, `created_at timestamptz NOT NULL`. Частичный уникальный индекс: `UNIQUE (is_current) WHERE is_current = true`.

### `items` (справочник предметов)
`id uuid PK`, `slug text UNIQUE NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.
`item_revisions`: `id uuid PK`, `item_id uuid FK → items ON DELETE RESTRICT NOT NULL`, `revision_no int NOT NULL`, `game_version_id uuid FK NULL`, `name text NOT NULL`, `item_type enum('weapon','armor','artifact','consumable','currency','cosmetic','collectible','other') NULL`, `icon_object_key text NULL`, `description text NULL`, `confidence enum NOT NULL DEFAULT 'unconfirmed'`, `is_current boolean NOT NULL DEFAULT true`, `created_at timestamptz NOT NULL`, `UNIQUE (item_id, revision_no)`, частичный уникальный индекс `(item_id) WHERE is_current`.

### `quests` / `quest_revisions`
`quests`: `id uuid PK`, `slug text UNIQUE NOT NULL`, `quest_type enum('main','side','faction','daily','event','collection','other') NOT NULL`, `side_scope enum('any','stalker','bandit') NOT NULL DEFAULT 'any'`, `faction_id uuid FK → factions ON DELETE RESTRICT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.
`quest_revisions`: шаблон + `title text NOT NULL`, `summary text NULL`, `level_hint text NULL`.

### `quest_steps` / `quest_step_revisions`
`quest_steps`: `id uuid PK`, `quest_id uuid FK → quests ON DELETE RESTRICT NOT NULL`, `step_key text NOT NULL`, `position int NOT NULL CHECK (position >= 0)`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (quest_id, step_key)`, `UNIQUE (quest_id, position)`.
`quest_step_revisions`: шаблон + `title text NOT NULL`, `description text NOT NULL`, `step_type enum('talk','visit','collect','kill','deliver','choose','use','other') NOT NULL`.

### `quest_edges` (зависимости/цепочки; ссылки на стабильные id заданий)
`id uuid PK`, `from_quest_id uuid FK → quests ON DELETE CASCADE NOT NULL`, `to_quest_id uuid FK → quests ON DELETE CASCADE NOT NULL`, `relation enum('prerequisite','unlocks','excludes','alternative') NOT NULL`, `condition jsonb NULL`, `created_at timestamptz NOT NULL`, `UNIQUE (from_quest_id, to_quest_id, relation)`, `CHECK (from_quest_id <> to_quest_id)`.

### `step_conditions`
`id uuid PK`, `step_id uuid FK → quest_steps ON DELETE CASCADE NOT NULL`, `condition_type enum('has_item','choice_made','quest_done','faction','reputation','other') NOT NULL`, `params jsonb NOT NULL DEFAULT '{}'`, `description text NULL`, `created_at timestamptz NOT NULL`, индекс `(step_id)`.

### `step_rewards` / `step_reward_revisions` (единая таблица наград шагов; `quest_rewards` не существует)
`step_rewards`: `id uuid PK`, `step_id uuid FK → quest_steps ON DELETE CASCADE NOT NULL`, `reward_key text NOT NULL`, `created_at timestamptz NOT NULL`, `UNIQUE (step_id, reward_key)`.
`step_reward_revisions`: шаблон + `item_id uuid FK → items ON DELETE RESTRICT NULL`, `reward_type enum('item','currency','reputation','experience','cosmetic','access','other') NOT NULL`, `amount numeric NULL`, `note text NULL`, `is_optimal boolean NOT NULL DEFAULT false`.

> Награда за завершение задания привязывается к последнему шагу задания (отдельной таблицы `quest_rewards` нет — устранено расхождение документации). Если у задания нет шагов, создаётся служебный шаг завершения.

### `dialogue_nodes` / `dialogue_node_revisions`
`dialogue_nodes`: `id uuid PK`, `dialogue_id uuid NOT NULL` (стабильный идентификатор диалога), `quest_id uuid FK → quests ON DELETE RESTRICT NULL`, `step_id uuid FK → quest_steps ON DELETE RESTRICT NULL`, `node_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (dialogue_id, node_key)`. Индексы `(quest_id)`, `(step_id)`.
`dialogue_node_revisions`: шаблон + `speaker text NOT NULL`, `npc_name text NULL`, `text text NOT NULL`, `position int NOT NULL CHECK (position >= 0)`.

### `dialogue_options` / `dialogue_option_revisions`
`dialogue_options`: `id uuid PK`, `node_id uuid FK → dialogue_nodes ON DELETE CASCADE NOT NULL`, `option_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (node_id, option_key)`, `UNIQUE (id, node_id)` (для составного FK из `character_choices`).
`dialogue_option_revisions`: шаблон + `text text NOT NULL`, `position int NOT NULL CHECK (position >= 0)`, `next_node_id uuid FK → dialogue_nodes ON DELETE SET NULL NULL`, `requirement jsonb NULL`, `is_recommended boolean NOT NULL DEFAULT false`, `recommendation_reason text NULL`.

> Правило: `is_recommended = true` допустимо только при `confidence IN ('verified_official','verified_multi')` и наличии доказательств (проверяется сервисом и data-quality тестом).

### `choice_consequences` / `choice_consequence_revisions`
`choice_consequences`: `id uuid PK`, `option_id uuid FK → dialogue_options ON DELETE CASCADE NOT NULL`, `consequence_key text NOT NULL`, `created_at timestamptz NOT NULL`, `UNIQUE (option_id, consequence_key)`.
`choice_consequence_revisions`: шаблон + `consequence_type enum('reward','reputation','quest_unlock','quest_block','dialogue_change','item','other') NOT NULL`, `target_quest_id uuid FK → quests ON DELETE RESTRICT NULL`, `target_step_id uuid FK → quest_steps ON DELETE RESTRICT NULL`, `target_item_id uuid FK → items ON DELETE RESTRICT NULL`, `params jsonb NOT NULL DEFAULT '{}'`, `description text NOT NULL`, `is_positive boolean NULL`, `CHECK (num_nonnulls(target_quest_id, target_step_id, target_item_id) <= 1)`.

## 6. Гайды и неизменяемые версии

### `guides`
`id uuid PK`, `slug text UNIQUE NOT NULL`, `title text NOT NULL`, `guide_type enum('walkthrough','quest','faction','collectibles','promo','other') NOT NULL`, `faction_id uuid FK → factions ON DELETE RESTRICT NULL`, `side_scope enum('any','stalker','bandit') NOT NULL DEFAULT 'any'`, `created_at timestamptz NOT NULL`, `updated_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.

### `guide_versions` (append-only; опубликованные версии неизменяемы)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| guide_id | uuid FK → guides ON DELETE RESTRICT NOT NULL | |
| version_no | int NOT NULL CHECK (version_no >= 1) | `UNIQUE (guide_id, version_no)` |
| game_version_id | uuid FK → game_versions ON DELETE RESTRICT NULL | для какой версии игры |
| status | enum(`draft`,`in_review`,`published`,`needs_review`,`outdated`,`archived`) NOT NULL | |
| change_summary | text NULL | что изменилось относительно прошлой версии |
| content_snapshot | jsonb NOT NULL | **полный материализованный снимок гайда на момент публикации** |
| content_hash | text NOT NULL | SHA-256 канонизированного `content_snapshot` |
| published_at | timestamptz NULL | |
| published_by | uuid FK → accounts ON DELETE SET NULL NULL | |
| created_at | timestamptz NOT NULL | |

Ограничения/триггеры:
- `CHECK (status <> 'published' OR published_at IS NOT NULL)`.
- Триггер запрещает `UPDATE` колонок `content_snapshot`, `content_hash`, `game_version_id`, `version_no` и запрещает `DELETE` для строк со статусом `published` (разрешена только смена статуса на `needs_review`/`outdated`/`archived`).
- Индекс `(guide_id, version_no DESC)`, `(status)`.
- Отображение гайда читает только `content_snapshot` (и `status`/метаданные) — без join к живым таблицам контента.

### `guide_version_items` (исправлено: без nullable-колонок в PK)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| guide_version_id | uuid FK → guide_versions ON DELETE CASCADE NOT NULL | |
| position | int NOT NULL CHECK (position >= 0) | `UNIQUE (guide_version_id, position)` |
| item_type | enum(`quest`,`quest_step`,`dialogue_option`,`map_marker`,`collectible`,`promo_code`,`reward_campaign`,`note`) NOT NULL | |
| quest_revision_id | uuid FK → quest_revisions ON DELETE RESTRICT NULL | |
| quest_step_revision_id | uuid FK → quest_step_revisions ON DELETE RESTRICT NULL | |
| dialogue_option_revision_id | uuid FK → dialogue_option_revisions ON DELETE RESTRICT NULL | |
| map_marker_revision_id | uuid FK → map_marker_revisions ON DELETE RESTRICT NULL | |
| collectible_revision_id | uuid FK → collectible_revisions ON DELETE RESTRICT NULL | |
| promo_code_id | uuid FK → promo_codes ON DELETE RESTRICT NULL | |
| reward_campaign_revision_id | uuid FK → reward_campaign_revisions ON DELETE RESTRICT NULL | |
| note | text NULL | произвольная заметка-пункт гайда |

Ограничения: `CHECK` — ровно одна ссылка (или ни одной для `note`): для `item_type = 'note'` все ссылки NULL; для остальных — ровно одна соответствующая типизированная ссылка (`CHECK (num_nonnulls(...) = 1 AND item_type <> 'note' OR item_type = 'note' AND num_nonnulls(...) = 0)`); индексы по каждой FK-колонке. Ссылки указывают на **конкретные ревизии**, а не на «живые» сущности.

## 7. Карта, тайники, коллекции, медиа

### `map_sources` (источник карты и его правовой статус)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| title | text NOT NULL | |
| provider | text NULL | автор/провайдер |
| license_name | text NOT NULL | |
| license_url | text NULL | |
| attribution_text | text NOT NULL | обязательная строка атрибуции |
| attribution_url | text NULL | |
| terms_url | text NULL | |
| tile_url_template | text NULL | для тайлового источника |
| source_object_key | text NULL | для изображения в S3 |
| coordinate_system | jsonb NOT NULL | описание границ/осей |
| is_allowed | boolean NOT NULL DEFAULT false | разрешено ли использование |
| verified_at | timestamptz NULL | |
| created_at / updated_at | timestamptz NOT NULL | |

`CHECK (tile_url_template IS NOT NULL OR source_object_key IS NOT NULL)`.

### `map_layers`
`id uuid PK`, `map_source_id uuid FK → map_sources ON DELETE RESTRICT NOT NULL`, `code text UNIQUE NOT NULL`, `title text NOT NULL`, `layer_type enum('base_map','region','underground','markers','heatmap','custom') NOT NULL`, `tile_config jsonb NOT NULL DEFAULT '{}'`, `coordinate_system jsonb NOT NULL`, `is_visible_default boolean NOT NULL DEFAULT true`, `sort_order int NOT NULL DEFAULT 0`, `attribution_override text NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`. Индекс `(map_source_id)`.

### `map_markers` / `map_marker_revisions`
`map_markers`: `id uuid PK`, `layer_id uuid FK → map_layers ON DELETE RESTRICT NOT NULL`, `marker_key text NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`, `UNIQUE (layer_id, marker_key)`.
`map_marker_revisions`: шаблон + `marker_type enum('stash','secret','collectible','npc','quest_point','promo','other') NOT NULL`, `title text NOT NULL`, `description text NULL`, `x_norm numeric(9,6) NOT NULL CHECK (x_norm BETWEEN 0 AND 1)`, `y_norm numeric(9,6) NOT NULL CHECK (y_norm BETWEEN 0 AND 1)`, `region_code text NULL`, `quest_id uuid FK → quests ON DELETE RESTRICT NULL`, `quest_step_id uuid FK → quest_steps ON DELETE RESTRICT NULL`, `collectible_id uuid FK → collectibles ON DELETE RESTRICT NULL`.

### `collectibles` / `collectible_revisions`
`collectibles`: `id uuid PK`, `code text UNIQUE NOT NULL`, `created_at timestamptz NOT NULL`, `archived_at timestamptz NULL`.
`collectible_revisions`: шаблон + `title text NOT NULL`, `category text NULL`, `description text NULL`, `total_expected int NULL CHECK (total_expected IS NULL OR total_expected >= 0)`.

### `media_assets`
`id uuid PK`, `object_key text UNIQUE NOT NULL`, `mime text NOT NULL`, `width int NULL`, `height int NULL`, `size_bytes bigint NOT NULL CHECK (size_bytes > 0)`, `sha256 text NOT NULL`, `author text NULL`, `license_note text NULL`, `source_url text NULL`, `created_at timestamptz NOT NULL`.

### `marker_media`
`id uuid PK`, `marker_id uuid FK → map_markers ON DELETE CASCADE NOT NULL`, `media_id uuid FK → media_assets ON DELETE RESTRICT NOT NULL`, `position int NOT NULL DEFAULT 0 CHECK (position >= 0)`, `caption text NULL`, `UNIQUE (marker_id, media_id)`.

## 8. Бесплатные награды: промокоды, раздачи, события, ограничения

### `reward_campaigns` (идентичность кампании)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| slug | text UNIQUE NOT NULL | |
| kind | enum(`promo_code`,`giveaway`,`event_reward`,`login_bonus`,`twitch_drop`,`other`) NOT NULL | |
| created_at / updated_at | timestamptz NOT NULL | |

### `reward_campaign_revisions` (версионируемое содержимое кампании)
шаблон ревизий + `title text NOT NULL`, `description text NULL`, `starts_at timestamptz NULL`, `ends_at timestamptz NULL`, `status enum('active','expired','upcoming','unknown','revoked') NOT NULL DEFAULT 'unknown'`, `source_id uuid FK → sources ON DELETE SET NULL NULL`, `last_verified_at timestamptz NULL`, `CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)`.

### `promo_codes`
`id uuid PK`, `campaign_id uuid FK → reward_campaigns ON DELETE CASCADE NOT NULL`, `code text NOT NULL`, `code_normalized text NOT NULL`, `redeem_url text NULL`, `note text NULL`, `created_at timestamptz NOT NULL`, `UNIQUE (campaign_id, code_normalized)`.

### `reward_items` (что даёт кампания)
`id uuid PK`, `campaign_id uuid FK → reward_campaigns ON DELETE CASCADE NOT NULL`, `reward_type enum('item','currency','reputation','experience','cosmetic','access','other') NOT NULL`, `item_id uuid FK → items ON DELETE RESTRICT NULL`, `amount numeric NULL`, `note text NULL`, `created_at timestamptz NOT NULL`.

### `reward_rules` (ограничения получения)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| campaign_id | uuid FK → reward_campaigns ON DELETE CASCADE NOT NULL | |
| rule_type | enum(`once_per_account`,`once_per_character`,`new_characters_only`,`region_allow`,`region_deny`,`time_window`,`event_participation`,`min_level`) NOT NULL | |
| params | jsonb NOT NULL DEFAULT '{}' | напр. `new_characters_only`: `{"character_created_after":"2026-01-01"}`; `time_window`: `{"from":"...","to":"..."}`; `event_participation`: `{"event_code":"..."}` |
| description | text NULL | |
| created_at | timestamptz NOT NULL | |

Индекс `(campaign_id, rule_type)`.

### `reward_region_rules`
`id uuid PK`, `campaign_id uuid FK → reward_campaigns ON DELETE CASCADE NOT NULL`, `mode enum('allow','deny') NOT NULL`, `country_code text NOT NULL CHECK (char_length(country_code) = 2)`, `UNIQUE (campaign_id, mode, country_code)`.

### `account_reward_claims` (получение на уровне аккаунта)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| account_id | uuid FK → accounts ON DELETE CASCADE NOT NULL | |
| campaign_id | uuid FK → reward_campaigns ON DELETE RESTRICT NOT NULL | |
| status | enum(`claimed`,`used`,`missed`,`skipped`) NOT NULL DEFAULT 'claimed' | |
| claimed_at | timestamptz NULL | |
| note | text NULL | |
| created_at / updated_at | timestamptz NOT NULL | |

Ограничение: `UNIQUE (account_id, campaign_id)`. Наличие строки со статусом `claimed`/`used` при правиле `once_per_account` **навсегда исключает повторное предложение** кампании на уровне аккаунта (проверка в сервисе + data-quality тест; UI не показывает такую награду как доступную).

### `character_reward_claims` (получение на уровне персонажа)
`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `campaign_id uuid FK → reward_campaigns ON DELETE RESTRICT NOT NULL`, `status enum('claimed','used','missed','skipped') NOT NULL DEFAULT 'claimed'`, `claimed_at timestamptz NULL`, `note text NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (character_id, campaign_id)`.

### Правила выдачи (движок `rewards`)

`evaluateRewardEligibility(account, character|null, campaign, now)` возвращает `eligible | already_received_account | already_received_character | not_new_character | region_denied | not_started | expired | revoked | event_not_participated | level_too_low`:

| Правило | Проверка | Поведение UI |
|---|---|---|
| `once_per_account` | есть `account_reward_claims` со статусом `claimed`/`used` для (account, campaign) | награда **не предлагается** как доступная (пометка «уже получено на аккаунте») |
| `once_per_character` | есть `character_reward_claims` для (character, campaign) | не предлагается этому персонажу; другим персонажам — можно (если нет account-ограничения) |
| `new_characters_only` | `character.created_at >= params.character_created_after` (или окно, заданное параметром) | только для подходящих персонажей; иначе причина отказа |
| `region_allow` / `region_deny` | `account.region_code` в списке allow / не в списке deny | при отказе — скрыто/недоступно с пояснением |
| `time_window` / `starts_at`/`ends_at` | `starts_at <= now < ends_at` | `upcoming` / `expired` |
| `event_participation` | участие в игровом событии (отметка/подтверждение) | требуется подтверждение участия |
| `min_level` | уровень персонажа (поле появится при необходимости; в v1 опционально) | при отказе — пояснение |
| статус `revoked` | ревизия кампании | не предлагается |

> Кампании с многократным получением (ежедневные логин-бонусы и т. п.) в v1 не поддерживаются: `UNIQUE (character_id, campaign_id)`/`UNIQUE (account_id, campaign_id)` фиксируют однократность. При необходимости повторяемости вводится `claim_seq` отдельным ADR.

## 9. Прогресс персонажа (изолирован)

> Термин `character_progress` в документации не используется: прогресс хранится в конкретных таблицах ниже (исправлено).

### `character_quest_status`
`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `quest_id uuid FK → quests ON DELETE RESTRICT NOT NULL`, `status enum('not_started','in_progress','done','skipped','blocked') NOT NULL DEFAULT 'not_started'`, `started_at timestamptz NULL`, `completed_at timestamptz NULL`, `note text NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (character_id, quest_id)`. Индекс `(character_id, status)`.

### `character_step_progress`
`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `step_id uuid FK → quest_steps ON DELETE RESTRICT NOT NULL`, `status enum('not_started','done','skipped') NOT NULL DEFAULT 'not_started'`, `completed_at timestamptz NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (character_id, step_id)`.

### `character_choices` (привязка к узлу диалога и прохождению)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| playthrough_id | uuid FK → playthroughs ON DELETE CASCADE NOT NULL | |
| character_id | uuid FK → characters ON DELETE CASCADE NOT NULL | денормализовано для изоляции; согласованность через составной FK |
| dialogue_node_id | uuid FK → dialogue_nodes ON DELETE RESTRICT NOT NULL | конкретный узел |
| dialogue_option_id | uuid FK → dialogue_options ON DELETE RESTRICT NOT NULL | выбранный вариант |
| game_version_id | uuid FK → game_versions ON DELETE RESTRICT NULL | |
| chosen_at | timestamptz NOT NULL | |
| note | text NULL | |
| created_at | timestamptz NOT NULL | |

Ограничения:
- `UNIQUE (playthrough_id, dialogue_node_id)` — один выбор на узел в рамках прохождения;
- составной FK `(dialogue_option_id, dialogue_node_id) REFERENCES dialogue_options(id, node_id)` — вариант обязан принадлежать узлу;
- составной FK `(playthrough_id, character_id) REFERENCES playthroughs(id, character_id)` — прохождение обязано принадлежать тому же персонажу;
- индексы `(character_id)`, `(dialogue_node_id)`.

### `character_markers`
`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `marker_id uuid FK → map_markers ON DELETE RESTRICT NOT NULL`, `found boolean NOT NULL DEFAULT false`, `found_at timestamptz NULL`, `UNIQUE (character_id, marker_id)`.

### `character_collectibles`
`id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `collectible_id uuid FK → collectibles ON DELETE RESTRICT NOT NULL`, `collected_count int NOT NULL DEFAULT 0 CHECK (collected_count >= 0)`, `completed_at timestamptz NULL`, `UNIQUE (character_id, collectible_id)`.

### `checklists` / `checklist_items` (материализованные чек-листы)
`checklists`: `id uuid PK`, `character_id uuid FK → characters ON DELETE CASCADE NOT NULL`, `guide_version_id uuid FK → guide_versions ON DELETE SET NULL NULL`, `scope enum('full','faction','collection','custom') NOT NULL`, `created_at timestamptz NOT NULL`.
`checklist_items`: `id uuid PK`, `checklist_id uuid FK → checklists ON DELETE CASCADE NOT NULL`, `item_type enum('quest','quest_step','map_marker','collectible','reward_campaign') NOT NULL`, `quest_id uuid FK → quests NULL`, `step_id uuid FK → quest_steps NULL`, `marker_id uuid FK → map_markers NULL`, `collectible_id uuid FK → collectibles NULL`, `campaign_id uuid FK → reward_campaigns NULL`, `is_done boolean NOT NULL DEFAULT false`, `done_at timestamptz NULL`, `position int NOT NULL CHECK (position >= 0)`, `CHECK` — ровно одна ссылка согласно `item_type`, `UNIQUE (checklist_id, item_type, coalesce(...))` заменяется на типизированные уникальности: частичные уникальные индексы `(checklist_id, quest_id) WHERE quest_id IS NOT NULL`, `(checklist_id, step_id) WHERE step_id IS NOT NULL`, `(checklist_id, marker_id) WHERE marker_id IS NOT NULL`, `(checklist_id, collectible_id) WHERE collectible_id IS NOT NULL`, `(checklist_id, campaign_id) WHERE campaign_id IS NOT NULL`.

## 10. Мониторинг, очередь и ревью

### `monitor_jobs`
`id uuid PK`, `source_id uuid FK → sources ON DELETE CASCADE NOT NULL`, `schedule_cron text NOT NULL`, `is_enabled boolean NOT NULL DEFAULT true`, `config jsonb NOT NULL DEFAULT '{}'`, `last_run_id uuid FK → job_runs ON DELETE SET NULL NULL`, `last_run_at timestamptz NULL`, `next_run_at timestamptz NULL`, `created_at / updated_at timestamptz NOT NULL`, `UNIQUE (source_id, schedule_cron)`.

### `job_runs` (единый журнал запусков фоновых задач; исправлено)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| job_type | enum(`source_monitor`,`change_detect`,`impact_analyze`,`backup`,`export`,`link_check`,`promo_expiry`,`other`) NOT NULL | |
| monitor_job_id | uuid FK → monitor_jobs ON DELETE SET NULL NULL | для source_monitor |
| queue_job_id | text NULL | id задания в pg-boss |
| started_at | timestamptz NOT NULL | |
| finished_at | timestamptz NULL | |
| status | enum(`running`,`ok`,`error`,`skipped`) NOT NULL DEFAULT 'running' | |
| stats | jsonb NOT NULL DEFAULT '{}' | счётчики, длительность, изменённые сущности |
| error | text NULL | |
| created_at | timestamptz NOT NULL | |

Индексы: `(job_type, started_at DESC)`, `(monitor_job_id, started_at DESC)`, `(status)`.

### `change_events`
`id uuid PK`, `source_id uuid FK → sources ON DELETE RESTRICT NOT NULL`, `snapshot_id uuid FK → source_snapshots ON DELETE RESTRICT NOT NULL`, `previous_snapshot_id uuid FK → source_snapshots ON DELETE RESTRICT NULL`, `severity enum('info','minor','major','critical') NOT NULL`, `summary text NOT NULL`, `diff jsonb NOT NULL DEFAULT '{}'`, `detected_at timestamptz NOT NULL`, `status enum('new','triaged','processed','ignored') NOT NULL DEFAULT 'new'`. Индекс `(source_id, detected_at DESC)`, `(status)`.

### `review_items` (типизированные FK вместо полиморфного target_id)
`id uuid PK`, `change_event_id uuid FK → change_events ON DELETE SET NULL NULL`, `reason text NOT NULL`, `status enum('open','in_progress','resolved','rejected') NOT NULL DEFAULT 'open'`, `assigned_to uuid FK → accounts ON DELETE SET NULL NULL`, `resolution_note text NULL`, `created_at timestamptz NOT NULL`, `resolved_at timestamptz NULL`, а также nullable FK-колонки: `claim_id → claims`, `quest_id → quests`, `quest_step_id → quest_steps`, `dialogue_option_id → dialogue_options`, `guide_id → guides`, `map_marker_id → map_markers`, `reward_campaign_id → reward_campaigns`, `CHECK (num_nonnulls(claim_id, quest_id, quest_step_id, dialogue_option_id, guide_id, map_marker_id, reward_campaign_id) = 1)`. Индексы по FK и `(status)`.

## 11. Аудит, бэкапы, экспорт

### `audit_log` (append-only)
`id uuid PK`, `actor_account_id uuid FK → accounts ON DELETE SET NULL NULL`, `action text NOT NULL`, `entity_type text NOT NULL`, `entity_id uuid NULL`, `before jsonb NULL`, `after jsonb NULL`, `request_id text NULL`, `created_at timestamptz NOT NULL`. Индекс `(entity_type, entity_id, created_at DESC)`. Триггер: только INSERT. (`entity_type/entity_id` здесь — журнальная запись без FK, не участвует в связях; для строгой типизации можно добавить nullable FK-колонки при необходимости.)

### `backup_runs`
`id uuid PK`, `backup_type enum('db_full','db_incremental','storage_manifest','user_export','verify_restore') NOT NULL`, `job_run_id uuid FK → job_runs ON DELETE SET NULL NULL`, `started_at timestamptz NOT NULL`, `finished_at timestamptz NULL`, `status enum('running','ok','error') NOT NULL DEFAULT 'running'`, `object_key text NULL`, `size_bytes bigint NULL`, `checksum text NULL`, `note text NULL`.

### `export_jobs`
`id uuid PK`, `account_id uuid FK → accounts ON DELETE CASCADE NOT NULL`, `character_id uuid FK → characters ON DELETE CASCADE NULL`, `format enum('json') NOT NULL DEFAULT 'json'`, `status enum('queued','running','done','error') NOT NULL DEFAULT 'queued'`, `object_key text NULL`, `expires_at timestamptz NULL`, `created_at timestamptz NOT NULL`.

## 12. Сводка ограничений целостности (БД-уровень)

1. `guide_versions`: триггер запрещает изменение `content_snapshot`, `content_hash`, `game_version_id`, `version_no` и удаление опубликованных версий; разрешены только переходы статуса `published → needs_review/outdated/archived`.
2. Все `*_revisions`, `source_snapshots`, `claim_history`, `claim_sources`, `audit_log` — append-only (триггеры на UPDATE/DELETE; для ревизий допускается только снятие/установка `is_current` в контролируемой транзакции).
3. Частичные уникальные индексы `is_current = true` на каждую таблицу ревизий — ровно одна текущая ревизия.
4. Все FK имеют явное `ON DELETE` (`CASCADE` для прогресса/сессий/связок гайда; `RESTRICT` для контента/источников; `SET NULL` для необязательных ссылок).
5. `CHECK`-ограничения: координаты `0..1`, `position >= 0`, `ends_at > starts_at`, ровно одна типизированная ссылка в `claims`/`review_items`/`guide_version_items`/`checklist_items`/`choice_consequence_revisions`, `from_quest_id <> to_quest_id`.
6. Уникальности: `(character_id, quest_id)`, `(character_id, step_id)`, `(character_id, marker_id)`, `(character_id, collectible_id)`, `(account_id, campaign_id)`, `(character_id, campaign_id)`, `(playthrough_id, dialogue_node_id)`, `(playthrough_id, character_id)` через `playthroughs UNIQUE(id, character_id)`, `(dialogue_option_id, dialogue_node_id)` через `dialogue_options UNIQUE(id, node_id)`.
7. Все таблицы имеют `id uuid PRIMARY KEY`; составных PK нет.
8. Миграции — только через Drizzle-миграции с ревью; перед применением в проде — автоматический снапшот (`ARCHITECTURE.md` §13).
