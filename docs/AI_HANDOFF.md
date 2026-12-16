# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-16 (ревизия 4 — точечные исправления после третьего независимого ревью PR #1)
**Этап:** 0 — фундамент и документация
**Ветка:** `docs/foundation-architecture`
**Pull Request:** [#1](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/1) — `docs/foundation-architecture` → `main` (обновлён, ожидает последнего ревью владельца и ChatGPT)

## 1. Что выполнено (ревизия 4)

Третье ревью приняло ревизию 3 по основным архитектурным направлениям. Устранены 4 точечных замечания:

1. **Источник каждой ревизии (ADR-0030).** В `DATA_MODEL.md` §5.0: `source_id uuid NOT NULL REFERENCES sources(id) ON DELETE RESTRICT` (вместо nullable/SET NULL); триггеры запрещают изменение `source_id` и удаление ревизий; источники не удаляются физически (`RESTRICT`); добавлен обязательный seed-источник `manual_owner_observation` (`source_type = owner_observation`, `tier = 3`, `url = manual://owner-observation`, `fetch_config = {"manual": true}`) для ручных наблюдений владельца; доказательства обязательны и для него, статус утверждения только по нему — не выше `community`; `reward_campaign_revisions.source_id` также `NOT NULL` + `RESTRICT`. Согласовано: `DATA_MODEL.md` (§4, §5.0, §8.1), `ARCHITECTURE.md` (§4.1, §5), `SOURCES.md`, `TASKS.md` (T-102, T-202, T-301), `FEATURE_MATRIX.md` (строки 3, 11, B), `PROJECT_STATUS.md`.
2. **Составной FK для истории получения наград (ADR-0031).** В `reward_campaign_revisions` добавлен `UNIQUE (id, campaign_id)`; в `account_reward_claims` и `character_reward_claims` — составной FK `(campaign_revision_id, campaign_id) REFERENCES reward_campaign_revisions (id, campaign_id) ON DELETE RESTRICT`. Добавлен негативный integration-тест T-606: ревизия кампании B не может быть записана в историю кампании A (ошибка FK `23503`), плюс положительный случай.
3. **Историческая точность игровых ссылок (ADR-0032).**
   - `reward_items.item_id` → `item_revision_id` (FK → `item_revisions`; `CHECK reward_type <> 'item' OR item_revision_id IS NOT NULL`).
   - `step_reward_revisions.item_id` → `item_revision_id`.
   - `choice_consequence_revisions.target_quest_id`/`target_step_id`/`target_item_id` → `target_quest_revision_id`/`target_step_revision_id`/`target_item_revision_id` (CHECK `num_nonnulls(...) <= 1`).
   - `character_choices`: добавлены `dialogue_node_revision_id` и `dialogue_option_revision_id` (NOT NULL) + составные FK `(dialogue_node_revision_id, dialogue_node_id) → dialogue_node_revisions(id, node_id)` и `(dialogue_option_revision_id, dialogue_option_id) → dialogue_option_revisions(id, option_id)`; для этого введены `UNIQUE (id, node_id)` в `dialogue_node_revisions` и `UNIQUE (id, option_id)` в `dialogue_option_revisions`; сохранены составные FK `(dialogue_option_id, dialogue_node_id) → dialogue_options(id, node_id)` и `(playthrough_id, character_id) → playthroughs(id, character_id)`.
   - В `DATA_MODEL.md` §5.1 добавлена таблица «Политика ссылок»: объяснено, какие ссылки намеренно остаются на стабильные идентификаторы (прогресс персонажа, ссылки ревизии на родителя, `map_marker_revisions` → задание/шаг/коллекция) и почему историческая неизменяемость обеспечивается `content_snapshot` и ревизиями.
4. **Уточнённый CHECK для `note` (ADR-0033).** `guide_version_items_type_ref_chk`: для `item_type = 'note'` — все FK NULL и `note IS NOT NULL`; для всех остальных `item_type` — соответствующий единственный FK NOT NULL, все прочие FK NULL и `note IS NULL`. Тест-кейсы расширены: положительные P1–P7 и отрицательные N1–N13 (`DATA_MODEL.md` §6), включая `quest + note='x'`, `quest_step + note='x'`, `note` с `note IS NULL`, `note` с любым FK, несуществующий UUID (`23503`).

## 2. Какие файлы изменены / добавлены (ревизия 4)

| Файл | Действие | Что изменено |
|---|---|---|
| `README.md` | изменён | Статус «ревизия 4», диапазон ADR-0001…ADR-0033 |
| `docs/DATA_MODEL.md` | изменён | `source_id NOT NULL`/`RESTRICT` в шаблоне ревизий и `reward_campaign_revisions`; seed `manual_owner_observation`; `UNIQUE (id, campaign_id)` и составные FK в историях наград; `item_revision_id`, `target_*_revision_id`, ревизии в `character_choices`; §5.1 «Политика ссылок»; CHECK `note` (P1–P7, N1–N13); обновлённая сводка §12 |
| `docs/ARCHITECTURE.md` | изменён | Статус ревизии 4; §4.1 (обязательный источник, `manual_owner_observation`, историческая точность ссылок, CHECK `note`); §5 (правило ручных наблюдений); §12 (состав integration-тестов) |
| `docs/DECISIONS.md` | изменён | Добавлены ADR-0030…ADR-0033; ADR-0015/0022/0023/0025 дополнены ссылками |
| `docs/SOURCES.md` | изменён | Раздел о seed-источнике `manual_owner_observation`, правилах доказательств и ограничении статуса `community` |
| `docs/TASKS.md` | изменён | T-013 (рев. 4, done), T-014 (ревью, review), T-015 (согласование, todo); уточнены T-102, T-202, T-301, T-304, T-402; добавлены T-606, T-607 |
| `docs/FEATURE_MATRIX.md` | изменён | Критерии строк 3, 5, 9, 11, B и примечание о ревизии 4 |
| `docs/PROJECT_STATUS.md` | изменён | Статус ревизии 4, 4 исправления, таблица фактически выполненных проверок и список запланированных |
| `docs/AI_HANDOFF.md` | изменён | Этот документ |
| `docs/PROJECT_BRIEF.md`, `docs/ROADMAP.md` | не менялись | Изменения ревизии 4 не затрагивают требования и этапы; roadmap-задачи отражены в `TASKS.md` |

Игровые данные, миграции и код приложения не добавлялись. `main` не изменялся.

## 3. Какие решения приняты (новые, ревизия 4)

- **ADR-0030 (proposed):** `source_id NOT NULL` + `ON DELETE RESTRICT` для всех ревизий; неизменяемость происхождения; seed `manual_owner_observation`; ограничение статуса для ручных наблюдений.
- **ADR-0031 (proposed):** `UNIQUE (id, campaign_id)` + составной FK `(campaign_revision_id, campaign_id)` в `account_reward_claims` и `character_reward_claims`; негативный тест T-606.
- **ADR-0032 (proposed):** исторические ссылки на ревизии в `reward_items`, `step_reward_revisions`, `choice_consequence_revisions`, `character_choices`; обоснование намеренно стабильных ссылок (§5.1).
- **ADR-0033 (proposed):** уточнённый CHECK `note` в `guide_version_items` + расширенные тест-кейсы P1–P7/N1–N13.

## 4. Проверки: что реально выполнено, а что запланировано

### Реально выполнено в ревизии 4 (документация и GitHub)

- Обновлены документы и ADR; все изменённые файлы отправлены в ветку `docs/foundation-architecture` через официальный GitHub MCP Server и проверены чтением из ветки через GitHub API.
- Проверено наличие ключевых изменений в удалённых файлах: `source_id NOT NULL`/`ON DELETE RESTRICT`, `manual_owner_observation`, `UNIQUE (id, campaign_id)`, `account_reward_claims`/`character_reward_claims` composite FK, `item_revision_id`, `target_quest_revision_id`/`target_step_revision_id`/`target_item_revision_id`, `dialogue_node_revision_id`/`dialogue_option_revision_id`, `note IS NULL` в CHECK, тест-кейсы P1–P7/N1–N13.
- Локальная сверка `DATA_MODEL.md`: отсутствуют устаревшие колонки `item_id`, `target_quest_id`, `target_step_id`, `target_item_id`; `source_id` ревизий — `NOT NULL`/`RESTRICT`.
- Сверка согласованности: `DATA_MODEL` ↔ `ARCHITECTURE` ↔ `SOURCES` ↔ `TASKS` ↔ `FEATURE_MATRIX` ↔ `DECISIONS` ↔ `PROJECT_STATUS` (единая терминология, ADR-0030…0033).
- `main` не изменялся: GitHub API `commits?sha=main` → head `bf3fb16bb6` «Initial commit».
- В репозитории только `README.md` и `docs/*.md`; секретов, кода приложения, миграций и игровых данных нет.

### Запланировано (не выполнено, этап 1+; код и миграции в этой корректировке не создаются)

- Integration-тесты CHECK `guide_version_items` (P1–P7, N1–N13) и `checklist_items` на PostgreSQL 18 — T-304, T-405.
- Негативный тест составного FK `(campaign_revision_id, campaign_id)`: ревизия кампании B в истории кампании A → `23503` — T-606.
- Тесты исторической точности ссылок (`character_choices` с чужой ревизией узла/варианта отклоняется; старые прохождения/гайды показывают исходные редакции; `choice_consequence_revisions`/`step_reward_revisions`/`reward_items` ссылаются на ревизии) — T-607.
- Тесты `source_id NOT NULL`/`RESTRICT`, seed `manual_owner_observation`, запрета подтверждения без доказательства, ограничения статуса `community` — T-102, T-202, T-207.
- Immutability-тесты после патчей — T-305, T-605.
- Проверка тулинга `next dev`, `next build`, `typecheck` на связке Node 26 / Next 16.5.x / TS 6.0.3 — T-109.
- Бэкапы/restore (`backup-verify`) — T-802.

## 5. Какие проблемы остались / открытые вопросы

1. ADR-0014…ADR-0033 в статусе `proposed` — ждут утверждения владельцем.
2. `main` технически не защищена (`protected: false`, rulesets → 403 на текущем плане) — решение владельца: апгрейд плана или организационный контроль (T-904).
3. Совместимость Node 26 / Next 16.5.x / TypeScript 6.0.3 не подтверждена до этапа 1 (T-109).
4. PostgreSQL 18 против 19; хостинг; верификация источников; привязка фракций к сторонам; политика скриншотов/карт.
5. `min_level`, Passkey и многократные награды вне v1.

## 6. Что требует проверки ChatGPT (последнее ревью)

1. **Источник ревизии:** `source_id NOT NULL` + `ON DELETE RESTRICT` в §5.0 и `reward_campaign_revisions`; неизменяемость происхождения (триггеры, запрет удаления источников); seed `manual_owner_observation` и правило статуса не выше `community`; согласованность ADR-0030 ↔ `DATA_MODEL` ↔ `TASKS` ↔ `FEATURE_MATRIX` ↔ `SOURCES`.
2. **Составной FK истории наград:** `UNIQUE (id, campaign_id)` в `reward_campaign_revisions`; составной FK `(campaign_revision_id, campaign_id)` в обеих таблицах историй; наличие негативного теста T-606.
3. **Историческая точность ссылок:** заменены ли `reward_items.item_id`, `step_reward_revisions.item_id`, `choice_consequence_revisions.target_*` на ревизии; сохранены ли в `character_choices` ревизии узла и варианта с составными FK согласованности; достаточно ли обоснование намеренно стабильных ссылок в §5.1; сохраняют ли старые гайды/прохождения исходное содержание.
4. **CHECK `note`:** для `note` — все FK NULL и `note IS NOT NULL`; для остальных типов — единственный соответствующий FK NOT NULL, прочие FK NULL и `note IS NULL`; полнота положительных (P1–P7) и отрицательных (N1–N13) тест-кейсов.
5. **Процесс:** изменены только необходимые документы и ADR; `main` не тронут; код/миграции/игровые данные/секреты не добавлялись; `AI_HANDOFF.md` и `PROJECT_STATUS.md` обновлены; в отчёте разделены выполненные и запланированные проверки.

## 7. Какой следующий шаг

1. ChatGPT проводит последнее ревью ревизии 4 в PR #1; замечания (если есть) вносятся в ветку `docs/foundation-architecture`.
2. Владелец утверждает архитектуру (ADR-0014…0033 переводятся в `accepted`) или возвращает на доработку.
3. Только после согласования — этап 1: каркас монорепозитория, seed `manual_owner_observation`, миграции с новыми ограничениями, приватный доступ (email+пароль), проверка тулинга (T-109), CI, Docker Compose, базовые тесты (T-101…T-109).
4. До согласования код приложения, миграции и игровые данные не создаются; `main` не изменяется.
