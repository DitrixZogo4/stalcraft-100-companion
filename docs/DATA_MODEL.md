# DATA MODEL — структура базы данных и модель игровых сущностей

> Статус: **предложение** (этап 0). СУБД — PostgreSQL 16, доступ через Drizzle ORM. Все таблицы содержат `id` (UUID v7), `created_at`, `updated_at`; для контентных таблиц — `archived_at` (мягкое удаление). Ниже — логическая схема; точные типы и индексы фиксируются в миграциях этапа 1.

## 1. Принципы моделирования

1. **Контент ≠ прогресс.** Игровые данные (задания, диалоги, маркеры, гайды) версионируются и принадлежат проекту; прогресс принадлежит конкретному персонажу.
2. **Всё игровое — через утверждения (claims).** Любой игровой факт (награда, координаты, последствие выбора) хранится как `claim` с источником и уровнем достоверности. Таблицы контента ссылаются на `claim_id` или сами являются claim-совместимыми (имеют `confidence`, `verified_at`).
3. **Неизменяемость версий.** `guide_versions` и `source_snapshots` — append-only. Обновление = новая запись, старая не меняется.
4. **Изоляция персонажа.** Таблицы прогресса имеют обязательный `character_id`; уникальные ключи включают его.
5. **Справочники vs контент.** Фракции, стороны, типы маркеров, типы наград — справочники, редактируемые владельцем; игровые детали (названия, координаты) — контент с источниками.

## 2. Пользователи и персонажи

### `users`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| email | citext UNIQUE | |
| password_hash | text | Argon2id; null при входе только по passkey |
| display_name | text | |
| role | enum(`owner`,`editor`,`viewer`) | владелец — `owner` |
| is_active | boolean | |
| last_login_at | timestamptz | |
| created_at / updated_at | timestamptz | |

### `characters`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| user_id | uuid FK → users | владелец профиля |
| name | text | имя персонажа |
| side | enum(`stalker`,`bandit`) | сторона |
| faction_id | uuid FK → factions NULL | выбранная фракционная ветка (если применимо) |
| faction_locked_at | timestamptz NULL | когда зафиксирован выбор ветки |
| notes | text | заметки пользователя |
| is_archived | boolean | мягкое удаление |
| created_at / updated_at | timestamptz | |

Индекс: `(user_id, is_archived)`.

### `factions` (справочник, наполняется после проверки источников)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| code | text UNIQUE | `zarya`, `rubezh`, `zavet`, `mercenaries` — коды фиксируются после утверждения |
| name | text | отображаемое название (из проверенного источника) |
| side | enum(`stalker`,`bandit`,`neutral`) NULL | принадлежность к стороне — **требует проверки по источникам**; допускает `neutral` и уточнение |
| description | text | |
| sort_order | int | |

> Состав «4 фракционные ветки: Заря, Рубеж, Завет, Наёмники» взят из брифа владельца. Привязка к сторонам в документации не утверждается как игровой факт и заполняется только по проверенным источникам (см. `SOURCES.md`).

### `character_factions` (история выборов/смены ветки)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| character_id | uuid FK → characters | |
| faction_id | uuid FK → factions | |
| selected_at | timestamptz | |
| is_current | boolean | |

## 3. Источники и достоверность

### `sources`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| code | text UNIQUE | короткий идентификатор, напр. `official-news` |
| title | text | |
| url | text | основной URL |
| source_type | enum(`official_site`,`official_news`,`official_social`,`patch_notes`,`wiki`,`community_guide`,`video`,`other`) | |
| tier | smallint | 0–4 (см. ARCHITECTURE §5) |
| license_note | text | условия использования/цитирования |
| fetch_config | jsonb | селекторы, частота, заголовки, лимиты |
| is_active | boolean | |
| last_checked_at / last_success_at | timestamptz | |
| created_at / updated_at | timestamptz | |

### `source_snapshots` (append-only)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| source_id | uuid FK → sources | |
| fetched_at | timestamptz | |
| url | text | фактический URL запроса |
| http_status | int | |
| content_hash | text | SHA-256 нормализованного содержимого |
| raw_object_key | text | ключ в S3 (сырой ответ) |
| normalized_text | text | извлечённый текст (для диффа) |
| diff_from_previous | jsonb NULL | сводка отличий |
| created_at | timestamptz | |

Индекс: `(source_id, fetched_at DESC)`.

### `claims` (атомарные игровые утверждения)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| subject_type | enum(`quest`,`quest_step`,`dialogue_option`,`reward`,`marker`,`collectible`,`promo`,`event`,`faction`,`npc`,`item`,`other`) | |
| subject_id | uuid NULL | ссылка на сущность (полиморфная; проверяется приложением) |
| claim_key | text | машиночитаемый ключ факта, напр. `reward.items` |
| value | jsonb | значение факта |
| confidence | enum(`verified_official`,`verified_multi`,`community`,`unconfirmed`,`disputed`,`outdated`) | |
| verified_at | timestamptz NULL | |
| verified_by | uuid FK → users NULL | |
| game_version_id | uuid FK → game_versions NULL | к какой версии игры относится |
| notes | text | |
| created_at / updated_at | timestamptz | |

Индексы: `(subject_type, subject_id)`, `(confidence)`.

### `claim_sources`
| Поле | Тип | Примечание |
|---|---|---|
| claim_id | uuid FK → claims | |
| source_id | uuid FK → sources | |
| snapshot_id | uuid FK → source_snapshots NULL | |
| quote | text | цитата/фрагмент |
| url | text | конкретная ссылка |
| seen_at | timestamptz | |
| PK | (claim_id, source_id) | |

### `claim_history` (append-only)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| claim_id | uuid FK → claims | |
| old_value / new_value | jsonb | |
| old_confidence / new_confidence | enum | |
| reason | text | |
| changed_by | uuid FK → users NULL | |
| change_event_id | uuid FK → change_events NULL | |
| created_at | timestamptz | |

## 4. Игровые сущности

### `game_versions`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| label | text | версия/патч (например, из патчноута) |
| released_at | date NULL | |
| source_id | uuid FK → sources NULL | |
| notes | text | |
| is_current | boolean | |

### `items` (предметы/награды, справочник)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| name | text | из проверенного источника |
| item_type | enum(`weapon`,`armor`,`artifact`,`consumable`,`currency`,`cosmetic`,`collectible`,`other`) NULL | уточняется |
| icon_object_key | text NULL | S3 |
| description | text | |
| claim_id | uuid FK → claims NULL | |

### `quests`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| slug | text UNIQUE | |
| title | text | |
| quest_type | enum(`main`,`side`,`faction`,`daily`,`event`,`collection`,`other`) | |
| side_scope | enum(`any`,`stalker`,`bandit`) | доступность по стороне |
| faction_id | uuid FK → factions NULL | привязка к ветке |
| summary | text | |
| level_hint | text NULL | если есть в источнике |
| game_version_id | uuid FK → game_versions NULL | |
| confidence | enum(…) | агрегированный статус |
| is_archived | boolean | |

### `quest_steps`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| quest_id | uuid FK → quests | |
| position | int | порядок в цепочке |
| title | text | |
| description | text | пошаговая инструкция |
| step_type | enum(`talk`,`visit`,`collect`,`kill`,`deliver`,`choose`,`use`,`other`) | |
| guide_version_id | uuid FK → guide_versions NULL | версия гайда, где шаг опубликован |
| confidence | enum(…) | |

Индекс: `(quest_id, position)` UNIQUE.

### `quest_edges` (зависимости/цепочки)
| Поле | Тип | Примечание |
|---|---|---|
| from_quest_id | uuid FK → quests | |
| to_quest_id | uuid FK → quests | |
| relation | enum(`prerequisite`,`unlocks`,`excludes`,`alternative`) | |
| condition | jsonb NULL | |
| PK | (from_quest_id, to_quest_id, relation) | |

### `step_conditions`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| step_id | uuid FK → quest_steps | |
| condition_type | enum(`has_item`,`choice_made`,`quest_done`,`faction`,`reputation`,`other`) | |
| params | jsonb | |
| description | text | |

### `step_rewards`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| step_id | uuid FK → quest_steps | |
| item_id | uuid FK → items NULL | |
| reward_type | enum(`item`,`currency`,`reputation`,`experience`,`cosmetic`,`access`,`other`) | |
| amount | numeric NULL | |
| note | text | |
| is_optimal | boolean | отметка «лучшая награда» |
| claim_id | uuid FK → claims NULL | |

### `dialogue_nodes`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| quest_id | uuid FK → quests NULL | |
| step_id | uuid FK → quest_steps NULL | |
| npc_name | text NULL | |
| speaker | text | кто говорит |
| text | text | реплика |
| node_key | text | стабильный ключ внутри диалога |
| position | int | |
| confidence | enum(…) | |

### `dialogue_options`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| node_id | uuid FK → dialogue_nodes | |
| option_key | text | |
| text | text | формулировка варианта ответа |
| position | int | |
| next_node_id | uuid FK → dialogue_nodes NULL | |
| requirement | jsonb NULL | условие доступности |
| is_recommended | boolean | «лучший вариант» |
| recommendation_reason | text NULL | обоснование |
| confidence | enum(…) | |

### `choice_consequences`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| option_id | uuid FK → dialogue_options | |
| consequence_type | enum(`reward`,`reputation`,`quest_unlock`,`quest_block`,`dialogue_change`,`item`,`other`) | |
| target_type | text NULL | тип затрагиваемой сущности |
| target_id | uuid NULL | |
| params | jsonb | |
| description | text | |
| is_positive | boolean NULL | |
| claim_id | uuid FK → claims NULL | |

### `guides` и `guide_versions`
`guides`: `id`, `slug UNIQUE`, `title`, `guide_type` (`walkthrough`,`quest`,`faction`,`collectibles`,`promo`,`other`), `faction_id NULL`, `side_scope`, `is_archived`, `created_at/updated_at`.

`guide_versions` (append-only): `id`, `guide_id FK`, `version_no int` (UNIQUE вместе с guide_id), `game_version_id FK NULL`, `status` (`draft`,`in_review`,`published`,`needs_review`,`outdated`,`archived`), `change_summary text`, `content_md text`, `published_at`, `published_by`, `created_at`. Индекс `(guide_id, version_no DESC)`. Запрет UPDATE/DELETE для опубликованных версий — триггер БД.

### `guide_version_items` (связь версии гайда с шагами/сущностями)
| Поле | Тип | Примечание |
|---|---|---|
| guide_version_id | uuid FK → guide_versions | |
| item_type | enum(`quest`,`quest_step`,`dialogue_option`,`marker`,`collectible`,`promo`,`reward_event`,`note`) | |
| item_id | uuid NULL | |
| position | int | |
| note | text NULL | |
| PK | (guide_version_id, item_type, item_id, position) | |

## 5. Карта, тайники, коллекции

### `map_layers`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| code | text UNIQUE | |
| title | text | |
| layer_type | enum(`base_map`,`region`,`underground`,`markers`,`heatmap`,`custom`) | |
| tile_config | jsonb | URL/шаблон тайлов или объект S3 |
| coordinate_system | jsonb | описание системы координат и границ |
| is_visible_default | boolean | |
| sort_order | int | |

### `map_markers`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| layer_id | uuid FK → map_layers | |
| marker_type | enum(`stash`,`secret`,`collectible`,`npc`,`quest_point`,`promo`,`other`) | |
| title | text | |
| description | text | |
| x_norm / y_norm | numeric | нормализованные координаты 0..1 в системе слоя |
| region_code | text NULL | |
| quest_id / quest_step_id | uuid NULL | привязка к заданию |
| collectible_id | uuid FK → collectibles NULL | |
| confidence | enum(…) | |
| is_archived | boolean | |

Индекс: `(layer_id, marker_type)`.

### `collectibles`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| code | text UNIQUE | |
| title | text | |
| category | text | тип коллекции (уточняется по источникам) |
| description | text | |
| total_expected | int NULL | сколько всего в коллекции (если известно) |
| claim_id | uuid FK → claims NULL | |

### `marker_media` / `media_assets`
`media_assets`: `id`, `object_key` (S3), `mime`, `width/height`, `size_bytes`, `sha256`, `author`, `license_note`, `source_url`, `created_at`.
`marker_media`: `marker_id FK`, `media_id FK`, `position`, `caption`, PK(`marker_id`,`media_id`).

## 6. Награды, промокоды, события

### `promo_codes`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| code | text | сам промокод (если публичный) |
| title | text | |
| description | text | |
| reward_summary | text | |
| starts_at / expires_at | timestamptz NULL | |
| status | enum(`active`,`expired`,`upcoming`,`unknown`,`revoked`) | |
| source_id | uuid FK → sources NULL | |
| claim_id | uuid FK → claims NULL | |
| last_verified_at | timestamptz | |

Индекс: `(status, expires_at)`.

### `reward_events`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| title | text | |
| event_type | enum(`giveaway`,`event`,`twitch_drop`,`login_reward`,`other`) | |
| description | text | |
| starts_at / ends_at | timestamptz NULL | |
| url | text | |
| source_id | uuid FK → sources NULL | |
| status | enum(`active`,`expired`,`upcoming`,`unknown`) | |

### `character_rewards` (получено/использовано персонажем)
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| character_id | uuid FK → characters | |
| promo_code_id | uuid FK → promo_codes NULL | |
| reward_event_id | uuid FK → reward_events NULL | |
| status | enum(`claimed`,`used`,`missed`,`skipped`) | |
| claimed_at | timestamptz NULL | |
| note | text | |

Уникальность: `(character_id, promo_code_id)` и `(character_id, reward_event_id)` (частичные уникальные индексы).

## 7. Прогресс персонажа (изолирован)

### `character_quest_status`
| Поле | Тип | Примечание |
|---|---|---|
| character_id | uuid FK → characters | |
| quest_id | uuid FK → quests | |
| status | enum(`not_started`,`in_progress`,`done`,`skipped`,`blocked`) | |
| started_at / completed_at | timestamptz NULL | |
| note | text | |
| PK | (character_id, quest_id) | |

### `character_step_progress`
| Поле | Тип | Примечание |
|---|---|---|
| character_id | uuid FK → characters | |
| step_id | uuid FK → quest_steps | |
| status | enum(`not_started`,`done`,`skipped`) | |
| completed_at | timestamptz NULL | |
| PK | (character_id, step_id) | |

### `character_choices`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| character_id | uuid FK → characters | |
| option_id | uuid FK → dialogue_options | |
| chosen_at | timestamptz | |
| note | text | |

Уникальность: `(character_id, option_id)`.

### `character_markers`
| Поле | Тип | Примечание |
|---|---|---|
| character_id | uuid FK → characters | |
| marker_id | uuid FK → map_markers | |
| found | boolean | |
| found_at | timestamptz NULL | |
| PK | (character_id, marker_id) | |

### `character_collectibles`
| Поле | Тип | Примечание |
|---|---|---|
| character_id | uuid FK → characters | |
| collectible_id | uuid FK → collectibles | |
| collected_count | int DEFAULT 0 | |
| completed_at | timestamptz NULL | |
| PK | (character_id, collectible_id) | |

### `checklists` / `checklist_items` (материализованные чек-листы)
`checklists`: `id`, `character_id FK`, `guide_version_id FK NULL`, `scope` (`full`,`faction`,`collection`,`custom`), `created_at`.
`checklist_items`: `id`, `checklist_id FK`, `item_type`, `item_id`, `is_done`, `done_at`, `position`; UNIQUE(`checklist_id`,`item_type`,`item_id`).
Чек-лист пересобирается из прогресса; ручные отметки разрешены только через `checklist_items` и синхронизируются с прогрессом.

## 8. Мониторинг и ревью

### `monitor_jobs`
`id`, `source_id FK`, `schedule_cron`, `is_enabled`, `last_run_at`, `next_run_at`, `last_status` (`ok`,`error`,`skipped`), `config jsonb`.

### `change_events`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| source_id | uuid FK → sources | |
| snapshot_id | uuid FK → source_snapshots | |
| previous_snapshot_id | uuid FK → source_snapshots NULL | |
| severity | enum(`info`,`minor`,`major`,`critical`) | |
| summary | text | |
| diff | jsonb | |
| detected_at | timestamptz | |
| status | enum(`new`,`triaged`,`processed`,`ignored`) | |

### `review_items`
| Поле | Тип | Примечание |
|---|---|---|
| id | uuid PK | |
| change_event_id | uuid FK → change_events NULL | |
| target_type | enum(`claim`,`quest`,`quest_step`,`dialogue_option`,`guide`,`marker`,`promo`,`reward_event`,`other`) | |
| target_id | uuid NULL | |
| reason | text | |
| status | enum(`open`,`in_progress`,`resolved`,`rejected`) | |
| assigned_to | uuid FK → users NULL | |
| resolution_note | text | |
| created_at / resolved_at | timestamptz | |

## 9. Аудит, бэкапы, экспорт

### `audit_log`
`id`, `actor_user_id NULL`, `action` (text), `entity_type`, `entity_id`, `before jsonb NULL`, `after jsonb NULL`, `request_id`, `created_at`. Append-only.

### `backup_runs`
`id`, `backup_type` (`db_full`,`db_incremental`,`storage_manifest`,`user_export`,`verify_restore`), `started_at`, `finished_at`, `status`, `object_key`, `size_bytes`, `checksum`, `note`.

### `export_jobs`
`id`, `user_id`, `character_id NULL`, `format` (`json`), `status`, `object_key`, `expires_at`, `created_at`.

### `user_settings`
`user_id PK`, `locale`, `theme`, `notifications jsonb`, `updated_at`.

## 10. Ограничения целостности (БД-уровень)

- `guide_versions`: триггер запрещает `UPDATE`/`DELETE` строк со статусом `published` (кроме смены статуса на `needs_review`/`outdated`/`archived` отдельным разрешённым переходом).
- `source_snapshots`, `claim_history`, `audit_log`: только `INSERT`.
- Все таблицы прогресса: `ON DELETE CASCADE` от `characters` (архивация персонажа — мягкая; каскад только при окончательном удалении владельцем).
- Контентные таблицы: `ON DELETE RESTRICT` для связей, чтобы нельзя было удалить задание с шагами/гайдами; удаление — только `archived_at`.
- Проверочные ограничения: `x_norm BETWEEN 0 AND 1`, `y_norm BETWEEN 0 AND 1`, `position >= 0`, `expires_at > starts_at` (если оба заданы).
- Миграции — только через Drizzle-миграции с ревью; перед применением в проде — автоматический снапшот (см. `ARCHITECTURE.md` §11).
