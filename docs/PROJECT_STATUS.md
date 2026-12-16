# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-16 (ревизия 4 — точечные исправления после третьего независимого ревью PR #1)
**Текущий этап:** 0 — проектный фундамент (документация и архитектура)
**Ветка:** `docs/foundation-architecture` → PR [#1](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/1) в `main` (обновлён, ожидает последнего ревью владельца и ChatGPT)
**Статус архитектуры:** `proposed` — ожидает согласования владельцем. Код приложения и миграции не создаются до согласования.

## Сводка

| Направление | Статус | Комментарий |
|---|---|---|
| Проектная документация | ✅ Готово (ревизия 4 на ревью) | README + 10 документов в `docs/` |
| Замечания третьего ревью PR #1 | ✅ Устранены (4 точечных) | см. раздел ниже; ADR-0030…0033 |
| Архитектура | 🟡 Предложена (ревизия 4) | Модульный монолит Next.js 16 + PostgreSQL 18 + воркер на pg-boss |
| Модель данных | 🟡 Предложена (ревизия 4) | `source_id NOT NULL`, составной FK историй наград, исторические ссылки на ревизии, уточнённый CHECK `note` |
| Система достоверности источников | 🟡 Спроектирована | Уровни S0–S4, статусы claim, seed `manual_owner_observation`, запрет подтверждения без доказательства |
| План автообновления | 🟡 Спроектирован | Мониторинг → дифф → impact → ревью → новая версия гайда; `job_runs` |
| План тестирования | 🟡 Спроектирован | Unit/contract/integration/data-quality/immutability/E2E/restore + тесты CHECK/FK |
| План резервного копирования | 🟡 Спроектирован | pg_dump + WAL, S3-версионирование, экспорт, restore-тесты |
| Код приложения | ⛔ Не начат | Запрещено до согласования архитектуры |
| Игровые данные | ⛔ Не собраны | Никаких выдуманных данных; наполнение — после этапа 2 |
| GitHub-инфраструктура | ✅ Настроена | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager |
| Техническая защита `main` | ⚠️ Отсутствует | API: `protected: false`; rulesets недоступны на текущем плане GitHub; действует организационный контроль (ADR-0029) |

## Что сделано в ревизии 4 (4 точечных замечания третьего ревью)

1. **Источник каждой ревизии (ADR-0030).** В шаблоне ревизий `DATA_MODEL.md` §5.0: `source_id uuid NOT NULL REFERENCES sources(id) ON DELETE RESTRICT`; изменение `source_id` и удаление ревизии запрещены триггером; источники не удаляются физически; добавлен обязательный seed-источник `manual_owner_observation` (`source_type = owner_observation`, `tier = 3`, `url = manual://owner-observation`) для ручных наблюдений владельца; подтверждение только им — не выше `community`; `reward_campaign_revisions.source_id` также `NOT NULL` + `RESTRICT`. Согласовано с `SOURCES.md`, `TASKS.md`, `FEATURE_MATRIX.md`, `ARCHITECTURE.md`.
2. **Составной FK истории наград (ADR-0031).** В `reward_campaign_revisions` добавлен `UNIQUE (id, campaign_id)`; в `account_reward_claims` и `character_reward_claims` — составной FK `(campaign_revision_id, campaign_id) → reward_campaign_revisions(id, campaign_id) ON DELETE RESTRICT`; добавлен негативный integration-тест T-606 (ревизия кампании B в истории кампании A → ошибка FK `23503`).
3. **Историческая точность игровых ссылок (ADR-0032).** `reward_items.item_id` → `item_revision_id`; `step_reward_revisions.item_id` → `item_revision_id`; `choice_consequence_revisions.target_quest_id/target_step_id/target_item_id` → `target_quest_revision_id/target_step_revision_id/target_item_revision_id`; в `character_choices` добавлены `dialogue_node_revision_id` и `dialogue_option_revision_id` (NOT NULL) с составными FK `(dialogue_node_revision_id, dialogue_node_id) → dialogue_node_revisions(id, node_id)` и `(dialogue_option_revision_id, dialogue_option_id) → dialogue_option_revisions(id, option_id)`; введены `UNIQUE (id, node_id)`/`UNIQUE (id, option_id)` в таблицах ревизий диалогов; в `DATA_MODEL.md` §5.1 описано, какие ссылки намеренно остаются на стабильные идентификаторы (прогресс персонажа, ссылки ревизии на родителя, `map_marker_revisions`) и почему историческая неизменяемость обеспечивается `content_snapshot` и ревизиями.
4. **Уточнённый CHECK для `note` (ADR-0033).** В `guide_version_items_type_ref_chk`: для `item_type = 'note'` — все FK NULL и `note IS NOT NULL`; для всех остальных типов — соответствующий единственный FK NOT NULL, все прочие FK NULL и `note IS NULL`. Тест-кейсы расширены: положительные P1–P7 и отрицательные N1–N13 (включая `quest + note='x'`, `quest_step + note='x'`, `note` с `note IS NULL`, `note` с любым FK, несуществующий UUID → `23503`).

## Фактически выполненные проверки ревизии 4

| Проверка | Как выполнена | Результат |
|---|---|---|
| Документы обновлены и согласованы | Локальная сверка терминов + проверка содержимого ветки через GitHub API | ✅ `source_id NOT NULL` в шаблоне ревизий, `manual_owner_observation` в `DATA_MODEL`/`SOURCES`, составной FK в историях наград, `item_revision_id`/`target_*_revision_id`/`dialogue_*_revision_id`, CHECK `note` с `note IS NULL` |
| Нет устаревших ссылок `item_id`, `target_quest_id`, `target_step_id`, `target_item_id` в модели | grep по `DATA_MODEL.md` | ✅ 0 вхождений |
| Все таблицы из `FEATURE_MATRIX.md` присутствуют в `DATA_MODEL.md`; терминология едина | сверка документов | ✅ |
| `main` не изменялся | GitHub API `commits?sha=main` | ✅ head `bf3fb16bb6` «Initial commit» |
| Секретов и выдуманных игровых данных в репозитории нет | проверка содержимого файлов | ✅ |
| Код приложения/миграции не создавались | проверка дерева ветки | ✅ только `README.md` и `docs/*.md` |

## Запланированные (ещё не выполненные) проверки — этап 1+

- Integration-тесты CHECK `guide_version_items` (P1–P7, N1–N13) и `checklist_items` на реальной PostgreSQL 18 (T-304, T-405).
- Негативный тест составного FK `(campaign_revision_id, campaign_id)` (T-606).
- Тесты исторической точности ссылок: `character_choices` с чужой ревизией узла/варианта отклоняется; старые прохождения/гайды показывают исходные редакции (T-607).
- Тесты `source_id NOT NULL`/`RESTRICT`, seed `manual_owner_observation`, запрета подтверждения без доказательства (T-102, T-202, T-207).
- Immutability-тесты после патчей (T-305, T-605), тулинг `next dev`/`next build`/`typecheck` (T-109), бэкапы/restore (T-802).

## Открытые вопросы (требуют решения владельца)

1. Утвердить ревизию 4 архитектуры и стека (ADR-0014…ADR-0033, `proposed`).
2. Утвердить модель данных (`DATA_MODEL.md`), включая строгие CHECK, ревизии, исторические ссылки и модель кампаний наград.
3. Подтвердить состав фракций и их привязку к сторонам по проверенным источникам.
4. Определить хостинг приложения.
5. Утвердить политику использования скриншотов и источников карт.
6. Утвердить приоритет наполнения контентом после этапа 2.
7. Подтвердить выбор PostgreSQL 18 против PostgreSQL 19.
8. Решить вопрос технической защиты `main` (апгрейд GitHub-плана или организационный контроль, ADR-0029, T-904).
9. Утвердить отказ от Passkey и `min_level` в v1.

## Риски

| Риск | Влияние | Митигация |
|---|---|---|
| Устаревание данных после патчей | Высокое | Мониторинг источников, `needs_review`, ревизии + снимки гайдов, исторические ссылки на ревизии |
| Недостоверные данные сообщества | Высокое | Уровни источников, `DISPUTED`, запрет подтверждений без доказательств, ограничение `manual_owner_observation` |
| Блокировка/ограничение источников при парсинге | Среднее | Соблюдение robots.txt/лимитов, адаптеры с ретраями, ручной ввод |
| Потеря пользовательского прогресса | Высокое | Экспорт, бэкапы, restore-тесты, обратимые миграции |
| Правовые ограничения по ассетам и картам | Среднее | `map_sources` с лицензией/атрибуцией, собственные скриншоты |
| Сложность модели ревизий и снимков | Среднее | Чёткие инварианты, immutability-тесты в CI, триггеры БД |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |
| Совместимость TS 6.0.3 / Node 26 / Next 16.5 | Среднее | Проверка `next dev`/`next build`/`typecheck` на этапе 1 (T-109) |
| Расползание объёма (12 крупных модулей) | Среднее | Этапность, MVP одного владельца, критерии выхода, `FEATURE_MATRIX.md` |

## Следующий шаг

Последнее ревью ChatGPT и согласование владельцем. До согласования — только правки документации. После согласования — этап 1: каркас монорепозитория (Node 26, Next.js 16.5, TypeScript 6.0.3, PostgreSQL 18, Drizzle, pg-boss), seed `manual_owner_observation`, миграции, приватный доступ владельца (email+пароль), CI, Docker Compose, базовые тесты и проверка тулинга (T-101…T-109).
