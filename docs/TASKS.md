# TASKS — реестр задач STALCRAFT 100% COMPANION

**Статусы:** `todo` · `in_progress` · `review` · `done` · `blocked`
**Типы:** `docs` · `arch` · `feat` · `data` · `infra` · `test` · `fix` · `research`
**Исполнители:** `dev` (AI-разработчик) · `owner` (владелец проекта) · `chatgpt` (независимая проверка)

> Трассировка задач к функциям и таблицам — через `FEATURE_MATRIX.md`. Терминология: `step_rewards`, `job_runs`, `reward_campaigns`/`reward_campaign_revisions`, `*_revisions`, `guide_versions.content_snapshot`, `account_reward_claims`/`character_reward_claims`.

## Этап 0 — Фундамент (завершён, ревизия 4 утверждена)

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-001 | docs | Подготовить пакет проектной документации | dev | done | Все файлы в ветке, ссылки валидны, PR открыт |
| T-002 | arch | Описать архитектуру, модули, потоки данных | dev | done | `ARCHITECTURE.md` покрывает обязательные разделы брифа |
| T-003 | arch | Описать модель данных и структуру БД | dev | done | `DATA_MODEL.md`: сущности, связи, ограничения, версионирование |
| T-004 | arch | Описать систему достоверности источников | dev | done | Уровни S0–S4, статусы claim, правила и UI-отображение |
| T-005 | arch | Описать план автообновления и интеграции | dev | done | Пайплайн, расписание, ограничения, адаптеры |
| T-006 | arch | Описать план тестирования и резервного копирования | dev | done | Уровни тестов, RPO/RTO, restore-проверки |
| T-007 | review | Независимая проверка документации (ChatGPT), раунд 1 | chatgpt | done | Замечания получены и зафиксированы в PR #1 |
| T-008 | docs | Устранить замечания ревью PR #1 (раунд 1): стек, неизменяемость контента, модель БД, награды, согласованность, MVP, матрица | dev | done | Все 7 блоков отражены в документах и ADR-0014…0021 |
| T-009 | infra | Настроить официальный GitHub MCP Server и безопасное хранение PAT | dev | done | `github-official` работает, токен в Credential Manager, `mcp.json` без секретов |
| T-010 | review | Независимое ревью ревизии 2 (ChatGPT), раунд 2 | chatgpt | done | Замечания получены и зафиксированы в PR #1 |
| T-011 | docs | Устранить замечания второго ревью (ревизия 3): очередь, строгие CHECK, неизменяемость кампаний, логика наград, ревизии связей/условий, claims предметов/фракций, авторизация, TypeScript, защита main | dev | done | Все 9 блоков отражены в документах и ADR-0022…0029 |
| T-012 | review | Независимое ревью ревизии 3 (ChatGPT), раунд 3 | chatgpt | done | Ревизия 3 принята по основным направлениям, осталось 4 точечных замечания |
| T-013 | docs | Точечные исправления ревизии 4: `source_id NOT NULL` + `manual_owner_observation`; составной FK `(campaign_revision_id, campaign_id)`; исторические ссылки (`reward_items`, `choice_consequence_revisions`, `character_choices`); уточнённый CHECK `note` | dev | done | ADR-0030…0033; обновлены `DATA_MODEL.md`, `ARCHITECTURE.md`, `DECISIONS.md`, `TASKS.md`, `FEATURE_MATRIX.md`, `SOURCES.md`, `PROJECT_STATUS.md`, `AI_HANDOFF.md` |
| T-014 | review | Последнее независимое ревью ревизии 4 (ChatGPT) | chatgpt | done | Замечаний нет; ревизия 4 согласована, PR #1 объединён в `main` (merge commit `b31fd4c156`) |
| T-015 | arch | Согласование архитектуры ревизии 4 владельцем | owner | done | Решение владельца: архитектура ревизии 4 утверждена; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted` |

## Этап 1 — Каркас проекта, приватный доступ и CI (текущий)

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-101 | infra | Инициализировать монорепозиторий (`apps/web`, `apps/worker`, `packages/*`) на Node.js 26 LTS, Next.js 16 Active LTS, TypeScript 6.0.3 strict | dev | done | Структура из `ARCHITECTURE.md` §2; `engines`/`.nvmrc` фиксируют Node 26; версии в lockfile. Реализовано в PR #2 (ветка `feat/step-1-monorepo-skeleton`), объединено в `main` (merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`) |
| T-102 | infra | PostgreSQL 18 + Drizzle + первая миграция ключевых таблиц | dev | done | Миграция применяется/откатывается; все таблицы с `id uuid PK`; seed-источник `manual_owner_observation`; `source_id NOT NULL`/`RESTRICT` в ревизиях; строгие CHECK `guide_version_items` (включая `note`) / `checklist_items`; составные FK `claim_sources(snapshot_id, source_id)` и `(campaign_revision_id, campaign_id)`; ревизии сущностей и таблицы кампаний наград. Реализовано в PR #3 (ветка `feat/step-1-postgres-drizzle`), объединено в `main` (merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`); замечание ревью по атомарности rollback исправлено (коммит `cc564d9`) |
| T-103 | feat | Приватный доступ одного владельца: email + пароль (Argon2id), сессии, защита маршрутов | dev | done | `password_hash NOT NULL`; все маршруты кроме `/login`, `/api/health` требуют сессию; регистрация закрыта; Passkey отсутствует в v1; тест 401/редиректа. Реализовано в PR #4 (ветка `feat/step-1-owner-auth`), объединено в `main` (merge commit `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`); замечания ревью (доверие к IP, узкий matcher Proxy) исправлены (коммит `2faf8e8`) |
| T-104 | feat | `/api/health`, базовый layout, страница-заглушка | dev | done | Healthcheck 200, страница открывается после входа. Реализовано в PR #5 (ветка `feat/step-1-health-layout`), объединено в `main` (merge commit `781a6d0f7e81f15d9578c38368efa53923dc3d6f`); замечание ревью по таймауту health-check исправлено (коммит `32a00be`) |
| T-105 | infra | CI GitHub Actions: lint, typecheck, unit, integration (PostgreSQL 18), build, migrate-check | dev | done | Workflow зелёный на PR; проверка версий Node/Next/PG. Реализовано в PR #6 (ветка `feat/step-1-github-actions-ci`), объединено в `main` (merge commit `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`); lint не добавлялся (не настроен, отложен на T-108); после T-107 в CI добавлены отдельные jobs `unit` (быстрые unit-тесты `pnpm test:unit` без PostgreSQL), `integration` (интеграционные наборы на PostgreSQL 18 отдельно) и `e2e` (Playwright), при этом наборы `test:db`/`test:core`/`test:web` сохранены |
| T-106 | infra | Docker Compose (web, worker, postgres, minio) | dev | done | `docker compose up` поднимает окружение; внешние брокеры отсутствуют. Реализовано в PR #7 (ветка `feat/step-1-docker-compose`), объединено в `main` (merge commit `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`); MinIO собирается из официального архива исходников (официальные образы/бинарники MinIO удалены); порты привязаны к `127.0.0.1`; в CI добавлены `docker compose config` и job `docker-smoke` (одноразовый сервис `migrate`, проверка таблицы `accounts` и числа миграций, healthchecks, web `/api/health` и `/login`, worker startup, S3-объект MinIO и запись PostgreSQL с проверкой сохранности после рестарта); финальный прогон `docker-smoke` в CI успешен (attempt 2 run 49904310839) |
| T-107 | test | Базовые unit/integration/smoke E2E тесты | dev | review | Тесты запускаются в CI. Реализовано в ветке `feat/step-1-testing-infrastructure` (PR #8 открыт, ожидает ревью ChatGPT; merge ещё не выполнялся): разделение на `pnpm test:unit` (без PostgreSQL: 24 core + 10 web), `pnpm test:integration` (PostgreSQL 18: 57 db + 12 core + 18 web HTTP), `pnpm test:e2e` (Playwright 1.66.0 + Chromium: 8 сценариев входа/выхода/health на реальной PostgreSQL 18), `pnpm test` (все три набора); в CI добавлены jobs `unit`, `integration` (вместо `tests`) и `e2e`; `test:db`/`test:core`/`test:web` сохранены |
| T-108 | infra | Линтер/форматтер/конвенции коммитов; pg-boss и журнал `job_runs` | dev | todo | ESLint/Prettier настроены; тестовое задание pg-boss пишет `job_runs` |
| T-109 | test | Проверка тулинга: `next dev`, `next build`, `typecheck` на связке Node 26 / Next 16.5.x / TypeScript 6.0.3 | dev | done | Все три команды успешны (фактически выполнено: Node 26.15.0, pnpm 12.29.0, Next.js 16.5.2, React 19.3.1, TypeScript 6.0.3); TS 7 не потребовался; реализовано в PR #2, объединено в `main` (merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`) |

## Этап 2 — Источники, достоверность, импорт

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-201 | feat | CRUD источников и снапшотов | dev | todo | Источник нельзя удалить физически; снапшоты append-only (триггер) |
| T-202 | feat | Утверждения (`claims`) с типизированной привязкой (включая `item_revision_id`, `faction_revision_id`, `quest_edge_revision_id`, `step_condition_revision_id`) и доказательствами (`claim_sources`) | dev | todo | CHECK «ровно одна из 12 ссылок»; несколько доказательств одного источника; составной FK `(snapshot_id, source_id)`; статус выше `unconfirmed` без доказательств невозможен (триггер + сервис); `manual_owner_observation` поддерживается и не даёт статус выше `community` |
| T-203 | feat | Админ-ревью утверждений и история `claim_history` | dev | todo | Подтверждение/опровержение пишется в `claim_history` и `audit_log` |
| T-204 | feat | Импортёр JSON/YAML с валидацией и отчётом ошибок | dev | todo | Ошибки не роняют импорт, отчёт по строкам |
| T-205 | test | Data-quality проверки в CI | dev | todo | Проверки ловят утверждения без источника, битые ссылки, циклы в цепочках заданий, недопустимые статусы |
| T-206 | research | Верифицировать и заполнить реестр источников (`SOURCES.md`) | dev + owner | todo | Каждый источник проверен, указаны tier и условия использования |
| T-207 | test | Тесты целостности `claim_sources`: снимок чужого источника отклоняется; несколько доказательств одного источника проходят | dev | todo | Integration-тесты зелёные (ошибка FK для чужого snapshot, успех для нескольких строк одного source) |

## Этап 3 — Задания, диалоги, версии гайдов

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-301 | feat | Ревизии сущностей (`*_revisions`): задания, шаги, **связи (`quest_edge_revisions`)**, **условия (`step_condition_revisions`)**, награды, диалоги, варианты, последствия | dev | todo | Append-only триггеры; частичный уникальный индекс `is_current`; **`source_id NOT NULL` + `ON DELETE RESTRICT`** в каждой ревизии (ручные наблюдения — `manual_owner_observation`); `created_at`; тесты ревизий и неизменяемости происхождения |
| T-302 | feat | Задания, цепочки, шаги, условия, награды (`step_rewards`/`step_reward_revisions`) | dev | todo | UI + API + тесты; запрет циклов в цепочках; `quest_rewards` отсутствует |
| T-303 | feat | Диалоговые деревья, варианты, последствия, рекомендации | dev | todo | Рекомендация только при `verified_official`/`verified_multi` + доказательства |
| T-304 | feat | Гайды и неизменяемые версии: `content_snapshot`, `content_hash`, `guide_version_items` на ревизии со строгим CHECK | dev | todo | Триггер запрещает UPDATE/DELETE `published`-версии; отображение читает только снимок; положительные P1–P7 и отрицательные N1–N13 тесты `item_type`/FK/`note` зелёные |
| T-305 | test | Immutability-тест: изменение контента, связей, условий и кампаний после публикации не меняет старую версию | dev | todo | Тест воспроизводит сценарий `ARCHITECTURE.md` §4.2 (2 патча, включая `quest_edges`/`step_conditions`) и подтверждает неизменность v1/v2; связанные гайды получают `needs_review` |
| T-306 | feat | Страницы гайдов, переключатель версий, баннер актуальности, поиск | dev | todo | SSR/SEO (внутри приватного доступа), поиск по контенту работает |
| T-307 | test | Проверка БД: соответствие типа последствия и целевой ревизии в `choice_consequence_revisions` (будущая задача, в этапе 1 не реализуется) | dev | todo | Сначала зафиксировать в `DATA_MODEL.md` матрицу допустимых пар `consequence_type` ↔ целевая ссылка (`target_quest_revision_id` / `target_step_revision_id` / `target_item_revision_id` / отсутствие цели — по типу); затем CHECK-ограничение на матрицу и integration-тесты (положительные и отрицательные пары); без миграций и кода в этапе 1 |

## Этап 4 — Персонажи и прогресс

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-401 | feat | Профили персонажей (сталкер/бандит), `character_factions`, `playthroughs` | dev | todo | Не более одной текущей фракции; история смены сохраняется; прогресс персонажей изолирован |
| T-402 | feat | Отметки шагов/заданий, выборы в диалогах (`character_choices`) | dev | todo | Выбор привязан к `playthrough_id` + `dialogue_node_id` + **`dialogue_node_revision_id`** + **`dialogue_option_revision_id`**; составные FK согласованности (вариант принадлежит узлу, ревизии принадлежат узлу/варианту, прохождение — персонажу); повторный выбор в том же прохождении отклоняется; старые прохождения показывают исходные редакции |
| T-403 | feat | Персональный чек-лист и прогресс 100% | dev | todo | Пересчёт из прогресса, фильтр «что осталось», изоляция по `character_id` |
| T-404 | feat | Экспорт/импорт JSON, мягкое удаление/восстановление | dev | todo | Round-trip экспорт→импорт не теряет данные |
| T-405 | test | Тесты строгих CHECK `checklist_items` | dev | todo | Неверные комбинации `item_type`/FK отклоняются; корректные проходят |

## Этап 5 — Карта и коллекции

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-501 | feat | `map_sources` (лицензия, атрибуция, `is_allowed`) и `map_layers` | dev | todo | Слой нельзя опубликовать без лицензии/атрибуции; атрибуция отображается в UI |
| T-502 | feat | Маркеры POI и их ревизии (`map_markers`/`map_marker_revisions`) | dev | todo | Координаты `0..1` (CHECK), привязка к заданиям/коллекциям, достоверность |
| T-503 | feat | Скриншоты и медиа-галерея (`media_assets`, `marker_media`) | dev | todo | Загрузка с проверкой MIME/размера, хранение в S3, автор/лицензия/источник |
| T-504 | feat | Фильтры, кластеризация, отметки «найдено» (`character_markers`) | dev | todo | Плавная работа на большом числе маркеров (нагрузочный тест) |
| T-505 | data | Импорт координат и слоёв из проверенных источников | dev | todo | Каждый маркер имеет источник/достоверность; экспорт включает лицензию/атрибуцию |

## Этап 6 — Центр наград

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-601 | feat | Кампании наград: `reward_campaigns`, неизменяемые `reward_campaign_revisions`, `promo_codes`/`reward_items`/`reward_rules`/`reward_region_rules` на ревизию, `reward_campaign_revocations` | dev | todo | Дочерние таблицы неизменяемы (триггеры); изменение промокода/условий = новая ревизия; старая ревизия сохраняет старые значения; статус кампании вычисляется по времени/отзыву |
| T-602 | feat | Движок правил `evaluateRewardEligibility`: AND, регион (deny > allow, отсутствие региона), `once_per_account`, `once_per_character`, `new_characters_only`, `event_participation`; учёт `character_event_participations` | dev | todo | Unit-тесты на все правила и комбинации; deny приоритетнее allow; allow + отсутствие региона → отказ; `min_level` отсутствует в v1 |
| T-603 | feat | Отметки получения на аккаунте и персонаже; статусная машина `claimed/used/missed/skipped`; запрет повторного предложения | dev | todo | Триггер запрещает недопустимые переходы; при `claimed`/`used` награда не показывается доступной; `skipped → claimed` разрешён при активной кампании; `missed`/`used` терминальны |
| T-604 | feat | Уведомления о скором истечении (в приложении) и задание `promo_expiry` | dev | todo | Настраиваются в профиле; задание переводит `claimed/skipped` в `missed` при истечении/отзыве, не меняя ревизию |
| T-605 | test | Integration-тесты кампаний наград | dev | todo | Неизменяемость старой ревизии после создания новой; запрет повторного получения; переходы статусов; вычисляемый `expired`/`revoked`; `reward_items.item_revision_id` фиксирует ревизию предмета |
| T-606 | test | Негативный integration-тест составного FK истории наград | dev | todo | Ревизия кампании B не может быть записана в `account_reward_claims`/`character_reward_claims` кампании A → ошибка FK `23503`; ревизия своей кампании записывается |
| T-607 | test | Тесты исторической точности ссылок | dev | todo | `character_choices` с ревизией узла/варианта чужой сущности отклоняется составным FK; после новой ревизии контента старое прохождение и старая версия гайда показывают исходные редакции; `choice_consequence_revisions`/`step_reward_revisions`/`reward_items` ссылаются на ревизии |
| T-608 | test | Проверка БД: двустороннее соответствие `reward_items.reward_type` ↔ `reward_items.item_revision_id` (будущая задача, в этапе 1 не реализуется) | dev | todo | Сначала зафиксировать в `DATA_MODEL.md` матрицу допустимых значений; затем CHECK в обе стороны: `reward_type = 'item'` → `item_revision_id IS NOT NULL`, `reward_type <> 'item'` → `item_revision_id IS NULL`; integration-тесты на обе стороны (положительные и отрицательные); без миграций и кода в этапе 1 |

## Этап 7 — Мониторинг и автообновление

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-701 | feat | Планировщик pg-boss и адаптеры источников | dev | todo | Ретраи, идемпотентность, журнал `job_runs` |
| T-702 | feat | Диффы, `change_events`, `review_items` | dev | todo | Изменение фикстуры создаёт событие и задачу ревью |
| T-703 | feat | Пометка затронутых утверждений/гайдов (`needs_review`) и публикация новой версии | dev | todo | Старая версия сохраняется и не изменяется; новая ревизия получает `source_id` и дату |
| T-704 | feat | Дашборд мониторинга и ошибок источников | dev | todo | Видны статусы, ошибки, история запусков `job_runs` |

## Этап 8 — Качество, безопасность, бэкапы

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-801 | test | Полный набор тестов и покрытие ключевых сценариев | dev | todo | Unit/integration/data-quality/immutability/E2E зелёные, включая тесты CHECK и FK |
| T-802 | infra | Бэкапы БД и S3, `backup-verify` | dev | todo | Успешный restore из последнего бэкапа; записи в `backup_runs`/`job_runs` |
| T-803 | infra | Аудит безопасности (приватный доступ, секреты, CSRF/XSS, rate-limit) | dev | todo | Секретов в репозитории нет; проверки проходят |
| T-804 | test | Нагрузочная проверка карты и списков | dev | todo | Целевые показатели отзывчивости достигнуты |

## Этап 9 — Релиз

| ID | Тип | Задача | Исполнитель | Статус | Критерии приёмки |
|---|---|---|---|---|---|
| T-901 | infra | Деплой и мониторинг | dev | todo | Приложение доступно владельцу, алерты работают |
| T-902 | data | Наполнение контентом по приоритетам владельца | dev + owner | todo | Контент опубликован с источниками |
| T-903 | docs | Ретроспектива и план развития | owner + dev | todo | Обновлён `ROADMAP.md`; при необходимости ADR на гостевой просмотр/Passkey |
| T-904 | infra | Решение по технической защите `main` (GitHub Pro/Team rulesets или сохранение организационного контроля) | owner | todo | Решение зафиксировано в ADR-0029/новом ADR; при включении rulesets — проверка API `protected=true` |
