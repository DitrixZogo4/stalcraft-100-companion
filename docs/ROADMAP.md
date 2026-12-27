# ROADMAP — STALCRAFT 100% COMPANION

> Оценки трудозатрат — относительные (S / M / L), не календарные обещания. Каждый этап завершается обновлением `PROJECT_STATUS.md` и `AI_HANDOFF.md`, проверками и PR. Трассировка функций по этапам — в `FEATURE_MATRIX.md`.

## Этап 0 — Фундамент и документация (завершён, ревизия 4 утверждена)

**Цель:** зафиксировать архитектуру, модель данных, процессы и планы до написания кода.

- [x] Бриф проекта, цели, рамки, ограничения
- [x] Архитектура и структура модулей (ревизия 4: актуальный стек, MVP одного владельца, только pg-boss)
- [x] Модель данных (ревизия 4: строгие CHECK, ревизии связей/условий/кампаний, claims для предметов/фракций, целостность snapshot→source, `source_id NOT NULL`, составной FK историй наград, исторические ссылки на ревизии, CHECK `note`)
- [x] Система достоверности источников (включая seed `manual_owner_observation`)
- [x] План автоматического обновления данных
- [x] План тестирования и резервного копирования
- [x] Реестр задач, решений (ADR-0001…0033), источников, handoff
- [x] Единая матрица функциональности (`FEATURE_MATRIX.md`)
- [x] Устранение замечаний ревью PR #1 (раунды 1, 2, 3)
- [x] Последнее ревью ChatGPT и согласование архитектуры владельцем (ревизия 4 утверждена; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 — `accepted`)
- [x] PR #1 объединён в `main` (merge commit `b31fd4c156`)

**Выход:** согласованная архитектура ревизии 4; PR #1 смержен владельцем. ✅ Выполнено.

## Этап 1 — Каркас проекта, приватный доступ и CI (завершён)

**Цель:** рабочий скелет монорепозитория с БД, приватной аутентификацией, API, CI и тестами.

- [x] Инициализация `apps/web`, `apps/worker`, `packages/*` (Node.js 26 LTS, Next.js 16.5.x, TypeScript 6.0.3, strict) — T-101, PR #2 объединён в `main` (merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`)
- [x] Проверка тулинга: успешные `next dev`, `next build`, `typecheck` на связке Node 26 / Next 16.5 / TS 6.0.3 (T-109) — фактически подтверждено, PR #2 объединён в `main`
- [x] PostgreSQL 18 + Drizzle, первая миграция ключевых таблиц (включая строгие CHECK с `note`, ревизии с `source_id NOT NULL`, seed `manual_owner_observation`, составные FK историй наград, исторические ссылки, кампании наград) — T-102, PR #3 объединён в `main` (merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`)
- [x] Приватный доступ одного владельца: email + пароль (Argon2id), серверные сессии, защита всех маршрутов кроме `/login` и `/api/health` — T-103, PR #4 объединён в `main` (merge commit `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`)
- [x] `/api/health`, базовый layout, страница-заглушка — T-104, PR #5 объединён в `main` (merge commit `781a6d0f7e81f15d9578c38368efa53923dc3d6f`)
- [x] GitHub Actions: lint, typecheck, unit, integration (PostgreSQL 18), build, migrate-check — T-105, PR #6 объединён в `main` (merge commit `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`)
- [x] Docker Compose (web, worker, postgres, minio) — T-106, PR #7 объединён в `main` (merge commit `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`)
- [x] Тесты: unit + integration + smoke E2E; проверка миграций вверх/вниз — T-107, PR #8 объединён в `main` (merge commit `fe3baead2cc0621e28ad3805c638fc85a0b235ba`)

**Выход:** CI зелёный, приложение поднимается одной командой, миграции применяются и откатываются, неаутентифицированный доступ закрыт, тулинг подтверждён. ✅ Выполнено (T-101…T-109 — `done`).

## Этап 2 — Источники, достоверность и импорт контента (текущий; T-201 — `done`, T-202 — `done`, T-203 — `done`, T-204 — `done`, T-205 — `done`, T-206 — `in_progress`, T-207 — `todo`)

**Цель:** реестр источников и управляемое наполнение данными.

- [x] CRUD источников и снапшотов — T-201, PR [#24](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/24) объединён в `main` (merge commit `65428be022a172c6f8756c6e2e464a71e662d02e`, статус `done`; миграция `0019_sources_no_physical_delete`, приватный реестр `/sources` и API `/api/sources/*`, история снимков только для чтения; пост-merge CI run [50549115836](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/50549115836) — `completed`/`success`, 9 применимых jobs `success`, `Commitlint` — `skipped`)
- [x] Ручной ввод утверждений (`claims`) с доказательствами (`claim_sources`, несколько на источник, составной FK snapshot→source) — T-202, PR [#26](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/26) объединён в `main` (merge commit `b7f2be35b78e00bedde0d5e68939934251641549`, статус `done`; core-модуль `packages/core/src/claims`, приватный owner-only API `/api/claims*`; fail-closed confidence: создание claim только `unconfirmed`, иной статус — `400 invalid_body`/`confidence_review_required` до транзакции; повышение confidence — только T-203; финальный PR CI run [50607764749](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/50607764749) — 10/10 jobs `success`; post-merge CI run [50609402441](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/50609402441) — 9 применимых jobs `success`, `Commitlint` — `skipped`); T-203 — `done` (PR #28), T-204 — `done` (PR #30), T-205 — `done` (PR #31, merge commit `467bb04fff259cf481113b83f9d28621944f7419`), T-206 — `in_progress`, T-207 — `todo`
- Подтверждения для заданий/шагов/диалогов/наград/маркеров/коллекций/предметов/фракций/связей/условий/кампаний
- Проверка URL, хранение снапшотов в S3, вычисление хэшей
- [x] Админ-ревью утверждений (подтвердить/опровергнуть/оспорить), история `claim_history`; запрет статуса выше `unconfirmed` без доказательств — T-203, PR [#28](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/28) объединён в `main` (merge commit `5f7c4da08ec35710f822d016b39013d364240d1c`, статус `done`; ветка `feat/t203-claims-review-history`, миграция `0020_audit_log`, core-ревью `reviewClaim`/`listClaimHistory`/`getClaimReviewDetail`/`checkClaimReviewPolicy`/`checkClaimReviewDecision`, API `/api/claims/[claimId]/review` и `/api/claims/[claimId]/history`, owner-only UI `/claims` и `/claims/[claimId]`; финальный PR CI run [50753078544](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/50753078544) — 10/10 jobs `success`; post-merge CI run [50754167776](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/50754167776) — 9 применимых jobs `success`, `Commitlint` — `skipped`; T-206 не выполнена)
- [x] Импортёр структурированных данных (JSON/YAML) с валидацией и отчётом об ошибках — T-204, `done` (PR [#30](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/30), ветка `feat/t204-claims-importer` от `main` `5fb6c3844b91c94830c54bf6efdca02b71535963`, историческая ветка до merge: `docs/IMPORTS.md`, core `packages/core/src/imports`, API `/api/imports/claims/preview` и `/api/imports/claims/apply`, owner-only UI `/imports`, отчёт по строкам; исправления по ревью (раунд 1): потоковое чтение тела запроса с немедленной отменой reader, readback claim/evidence до `COMMIT`, идемпотентность Apply (UUID `idempotencyKey`, дайджест, сохранённый отчёт, 409 `idempotency_conflict`, advisory-блокировка, возобновление `in_progress`), ключ UI в `sessionStorage`; раунд 2: сверка неопределённого `COMMIT` по журналу (`operation_pending`/503, операция остаётся `in_progress`), fail-closed сохранение ключа идемпотентности в UI; раунд 3: одна активная pending-операция Apply в `sessionStorage` (строго UUID, формат и SHA-256 дайджест без содержимого файла), восстановление после reload, запрет смены файла/формата и Reset до терминального результата (`200`-отчёт или подтверждённый `409 idempotency_conflict`), повреждённая запись блокирует Apply и не удаляется; раунд 4: терминальный Apply-отчёт только при структурно валидном `mode === "apply"`, `409` закрывает операцию только при точном `error === "idempotency_conflict"` (Preview-ответы, иные `409` и невалидный JSON сохраняют pending и UUID; web unit 83, всего unit 401); аддитивная миграция `0021_claim_import_operations` (таблицы `claim_import_operations`, `claim_import_operation_rows`, down-SQL; 70 таблиц, 22 миграции; `claim_key` не уникален); PR #30 объединён в `main` (merge commit `55b8d396f09900f05bf55f90408cd0316d07466c`); финальный PR CI 51958426946 — 10/10 jobs success; post-merge CI 51959255994 — 9 применимых jobs success)
- [x] Data-quality проверки в CI — T-205, `done` (PR [#31](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/31), ветка `feat/t205-data-quality-ci`): read-only checks на PostgreSQL 18 для evidence, URL syntax, same-source references, manual observation boundaries, quest dependency cycles и lifecycle statuses; warnings/errors документированы в `docs/DATA_QUALITY.md`; PR [#31](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/31) объединён в `main` (merge commit `467bb04fff259cf481113b83f9d28621944f7419`, финальный head `9b05a445c5e8006b31a9ce5013b0ee83f539d1f0`); PR CI [51965082853](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/51965082853) — 11/11 jobs `success`; post-merge CI [51967486252](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/51967486252) — 10 применимых jobs `success`, Commitlint — `skipped` штатно.
- [ ] Верификация источников и условий использования — T-206, in_progress: источник EXBO-Studio/stalzone-database проверен как S0 (Apache-2.0; официальный STALZONE API docs описывает получение JSON и embedding иконок); seed `stalzone_item_database_github` добавлен миграцией `0022` и остаётся `is_active=false`. Реализованы parser JSON, потоковый bounded TAR.GZ scanner, PNG validation с CRC, pinned commit/archive SHA, owner-only preview и явный Apply с серверной проверкой single-owner инварианта (ровно один аккаунт, ID сессии совпадает; второй аккаунт блокируется); добавлен HTTP integration test; новые/обновлённые карточки записываются транзакционно как `unconfirmed` revisions, исходный JSON/provenance сохраняются в `item_revisions` (миграция `0024`; миграция `0025` блокирует активацию и изменение endpoint/fetch policy через registry и прямой UPDATE), PNG — в S3 content-addressed. UI `/items`, preview API и отдельная очередь `exbo_item_apply`. Нет автоматического polling, snapshots/monitor jobs, claims или повышения confidence. Миграции `0022–0025` имеют rollback/re-apply coverage, ожидаемая схема — 71 таблица / 26 миграций. Источник помечен `isProtected`; generic `/sources` API и прямой UPDATE не могут включить polling. Тесты расширены, но PR CI пока не подтверждён: run `51987666081` для PR и отдельный minimal runner probe `51987550672` (один `echo`, без checkout/actions) завершились до первого шага (`runner_id=0`, `steps=[]`); временный workflow удалён. Это указывает на runner admission/provisioning вне конфигурации основного pipeline, но точная account/repo причина через доступный API не видна. Статус останется in_progress до реального зелёного CI и независимой проверки. Production OAuth API EXBO остаётся отдельной owner approval; сайты и сообщества не скрейпить без проверки прав.

**Выход:** можно внести фракции/предметы/задания/шаги с источниками и статусами достоверности; ни одна запись без источника не публикуется как подтверждённая.

## Этап 3 — Задания, шаги, связи, диалоги и версии гайдов

**Цель:** ядро прохождения с исторической неизменяемостью.

- Ревизии сущностей (`*_revisions`) для заданий, шагов, **связей (`quest_edge_revisions`)**, **условий (`step_condition_revisions`)**, наград, диалогов, вариантов, последствий; каждая ревизия с `source_id NOT NULL` (ручные наблюдения — `manual_owner_observation`)
- Задания, цепочки, шаги, условия, награды (`step_rewards`); исторические ссылки последствий/наград на конкретные ревизии
- Диалоговые деревья, варианты, последствия, рекомендации «лучший выбор»
- Гайды и неизменяемые версии: `content_snapshot`, `guide_version_items` на конкретные ревизии (строгий CHECK с `note`), публикация, история версий, переключатель версий
- Страницы гайдов (внутри приватного доступа), поиск по контенту

**Выход:** сквозной сценарий «гайд → задание → шаг → диалог → последствие» работает и покрыт тестами; immutability-тест подтверждает неизменность старой версии после изменения контента (включая связи и условия).

## Этап 4 — Персонажи и персональный прогресс

**Цель:** изолированный прогресс и чек-лист.

- Профили персонажей (сталкер/бандит), выбор фракционной ветки (`character_factions`), плейтуны
- Отметки шагов/заданий, выборы в диалогах (`character_choices` с привязкой к `playthroughs`, узлу и конкретным редакциям узла/варианта)
- Персональный чек-лист (`checklist_items` со строгим CHECK) и прогресс 100%, фильтры «что осталось»
- Экспорт/импорт JSON, мягкое удаление/восстановление

**Выход:** два персонажа разных сторон не смешивают прогресс (подтверждено тестами); экспорт/импорт сохраняет все данные.

## Этап 5 — Интерактивная карта, тайники и коллекции

**Цель:** карта и коллекционные предметы.

- `map_sources` (лицензия, атрибуция, `is_allowed`), слои карты, координатная система
- Маркеры POI (тайники, секреты, коллекции) в нормализованных координатах, ревизии маркеров
- Скриншоты и медиа-галерея (автор, лицензия, источник), привязка к заданиям
- Фильтры, кластеризация, отметки «найдено» для персонажа, обязательная атрибуция в UI
- Импорт координат/слоёв из проверенных источников

**Выход:** карта с фильтрами и отметками работает; все маркеры имеют источник/достоверность; у каждого слоя заполнены лицензия и атрибуция.

## Этап 6 — Центр наград: промокоды, раздачи, события

**Цель:** актуальные бесплатные награды с корректными ограничениями.

- Кампании наград и их неизменяемые ревизии, промокоды, состав награды, правила, региональные правила
- Движок правил: AND; регион (`allow`/`deny`, deny > allow, отсутствие региона); `once_per_account`; `once_per_character`; `new_characters_only`; `event_participation`
- Учёт участия в событиях (`character_event_participations`)
- Отметки «получено/использовано/пропущено/пропущено по истечении» на аккаунте и персонаже; статусная машина; запрет повторного предложения account-level награды
- Вычисляемый статус кампании (`active`/`upcoming`/`expired`/`revoked`), фоновое задание `promo_expiry`
- Уведомления (в приложении; email/webhook — опционально)

**Выход:** истёкшие промокоды автоматически помечаются; правила и переходы статусов покрыты unit/integration-тестами; account-level полученная награда больше не предлагается.

## Этап 7 — Мониторинг изменений и автообновление

**Цель:** гайды сами сигнализируют об устаревании.

- Планировщик (pg-boss) и адаптеры источников (RSS/HTML/API), снапшоты, диффы, журнал `job_runs`
- `change_events` → `review_items`, пометка затронутых утверждений и гайдов (снимки не меняются)
- Публикация новых версий гайдов после ревью, старая версия сохраняется
- Дашборд мониторинга и ошибок источников

**Выход:** тестовое изменение на фикстуре источника приводит к цепочке: событие → ревью → новая версия гайда, старая версия доступна и не изменилась.

## Этап 8 — Качество, безопасность, резервное копирование

**Цель:** готовность к надёжной эксплуатации.

- Полный набор тестов (unit/integration/data-quality/immutability/E2E), включая тесты неверных комбинаций CHECK и составного FK
- Бэкапы БД и S3 по расписанию, автоматический `backup-verify` (restore в чистую среду)
- Аудит безопасности: секреты, приватный доступ, CSRF/XSS, rate-limit
- Нагрузочная проверка карты и списков

**Выход:** успешный тест восстановления из бэкапа; E2E-прогон ключевых сценариев зелёный.

## Этап 9 — Релиз и развитие

**Цель:** публичный запуск и сопровождение.

- Деплой (Docker Compose), мониторинг, алерты
- Наполнение контентом по приоритетам владельца (фракции/задания/коллекции)
- Обратная связь, исправления, регулярные обновления гайдов
- Ретроспектива и план следующих улучшений (включая возможный гостевой просмотр и Passkey — отдельными ADR)

**Выход:** приложение доступно владельцу, процесс обновления контента работает регулярно.
