# STALCRAFT 100% COMPANION

Веб-приложение — компаньон для полного (100%) прохождения **STALCRAFT: X**: пошаговые гайды по сюжетным и побочным заданиям, ветвления диалогов и последствия выборов, тайники и коллекционные предметы с привязкой к интерактивной карте, центр бесплатных наград и промокодов, мониторинг изменений игры и персональный чек-лист прохождения для каждого персонажа.

> **Статус:** этап 0 завершён — архитектура ревизии 4 утверждена владельцем (ADR-0014…ADR-0028, ADR-0030…ADR-0033 — `accepted`), PR #1 объединён в `main` (merge commit `b31fd4c156`). Этап 1: T-101 и T-109 объединены в `main` (PR #2, merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), T-102 объединена в `main` (PR #3, merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`). Задача T-103 (приватная аутентификация одного владельца: Argon2id, серверные сессии, CSRF, rate limit в PostgreSQL, `/login`, защита маршрутов, одноразовый bootstrap владельца) реализована в ветке `feat/step-1-owner-auth` (PR #4, ожидает ревью). Игровые модули ещё не добавлены; игровых данных нет (кроме служебного seed-источника `manual_owner_observation`).

## Документация

| Документ | Назначение |
|---|---|
| [docs/PROJECT_BRIEF.md](docs/PROJECT_BRIEF.md) | Видение, цели, рамки, аудитория, ограничения |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Архитектура, актуальный стек, модули, неизменяемость контента, интеграции, тестирование, бэкапы |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | Структура БД и модель игровых сущностей (ревизии, снимки гайдов, строгие CHECK, награды, прогресс) |
| [docs/FEATURE_MATRIX.md](docs/FEATURE_MATRIX.md) | Единая матрица: функция → модуль → таблицы → сценарий → этап → критерий приёмки |
| [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) | Текущее состояние проекта и открытые вопросы |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Этапы развития и критерии выхода |
| [docs/TASKS.md](docs/TASKS.md) | Реестр задач и бэклог |
| [docs/SOURCES.md](docs/SOURCES.md) | Реестр источников и система достоверности данных |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Журнал архитектурных решений (ADR-0001…ADR-0033) |
| [docs/AI_HANDOFF.md](docs/AI_HANDOFF.md) | Передача контекста между исполнителями (разработчик ↔ ChatGPT ↔ владелец) |

## Структура монорепозитория (этап 1, T-101)

```text
apps/
  web/        @stalcraft/web     — Next.js 16.5.2 (App Router), React 19.3.1, страница-заглушка
  worker/     @stalcraft/worker  — точка входа фонового воркера (Node.js 26, нативный запуск .ts)
packages/
  shared/     @stalcraft/shared  — общие константы и типы
  core/       @stalcraft/core    — доменные сервисы (T-103: аутентификация владельца — Argon2id, сессии, CSRF, rate limit, bootstrap)
  db/         @stalcraft/db      — PostgreSQL 18 + Drizzle ORM: схема, миграции, клиент БД, интеграционные тесты
  sources/    @stalcraft/sources — адаптеры источников (позже)
  map/        @stalcraft/map     — карта и маркеры (позже)
  ui/         @stalcraft/ui      — UI-компоненты (позже)
```

Требования: **Node.js 26 LTS** (`engines.node >= 26.15.0 <27`, `.nvmrc`/`.node-version` → `26.15.0`) и **pnpm 12.29.0** (`packageManager`). Точные версии зафиксированы в `pnpm-lock.yaml`.

```bash
pnpm install            # установка зависимостей воркспейса
pnpm dev                # next dev (apps/web)
pnpm build              # next build (apps/web)
pnpm start              # next start (apps/web)
pnpm worker:start       # запуск воркера: node src/index.ts (apps/worker)
pnpm worker:dev         # запуск воркера в watch-режиме
pnpm typecheck          # tsc --noEmit во всех пакетах (pnpm -r --if-present typecheck)

# База данных (требуется PostgreSQL 18 и заполненный .env — см. ниже)
pnpm db:verify          # проверка подключения к PostgreSQL 18 (без вывода секретов)
pnpm db:generate        # сгенерировать новую Drizzle-миграцию по изменению схемы
pnpm db:check           # проверка консистентности миграций
pnpm db:migrate         # применить миграции из packages/db/drizzle
pnpm db:rollback        # откатить миграции (-- --steps N — последние N; только *_test или ALLOW_DB_ROLLBACK=confirm)
pnpm test:db            # интеграционные тесты БД на реальном PostgreSQL 18 (TEST_DATABASE_URL, имя БД *_test)
pnpm test:core          # интеграционные тесты аутентификации (PostgreSQL 18)
pnpm test:web           # HTTP-интеграционные тесты Next.js + PostgreSQL 18 (сборка и запуск production-сервера)
pnpm test               # все интеграционные тесты последовательно (db → core → web)

# Аутентификация владельца (T-103)
pnpm auth:bootstrap     # одноразовое создание единственного владельца (email + пароль; интерактивно или OWNER_EMAIL/OWNER_PASSWORD)
```

Строгий TypeScript задан в `tsconfig.base.json` (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noUnusedLocals`, `noUnusedParameters` и др.); пакеты импортируются через `workspace:*`, исходники пакетов подключаются в Next через `transpilePackages`.

## База данных (этап 1, T-102)

- **СУБД и доступ:** PostgreSQL 18 (проверено на 18.7) + Drizzle ORM 0.45.4 (адаптер `node-postgres`), драйвер `pg` 8.23.1, Drizzle Kit 0.31.11. UI и другие пакеты работают с БД только через `@stalcraft/db`.
- **Окружение:** скопируйте `.env.example` → `.env` и задайте `DATABASE_URL` (приложение/миграции) и `TEST_DATABASE_URL` (одноразовая БД, имя обязательно заканчивается на `_test`). Файл `.env` в Git не попадает; строка подключения и пароль никогда не логируются.
- **Схема:** 60 таблиц по `docs/DATA_MODEL.md` (ревизия 4 + дополнение T-103 `auth_login_attempts`, ADR-0034), у каждой `id uuid PRIMARY KEY`; все 13 таблиц ревизий — `source_id NOT NULL` + `ON DELETE RESTRICT`. Таблицы будущих этапов (`media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`) не создавались.
- **Миграции:** `packages/db/drizzle/0000_extensions_and_enums` … `0011_auth_rate_limits` — 12 логических блоков (ENUM/расширения → core → контент → карта → кампании наград → гайды → персонажи/прогресс → награды персонажей → claims/доказательства → CHECK/триггеры → seed `manual_owner_observation` → `auth_login_attempts` для rate limit входа). Единственная запись-семя — источник `manual_owner_observation` со значениями из `DATA_MODEL.md` §4.
- **Откат:** Drizzle Kit не делает автоматический down, поэтому для каждой миграции есть `packages/db/drizzle/down/<tag>.down.sql`, а `pnpm db:rollback` на каждом шаге берёт выделенное соединение (`pool.connect()`) и выполняет `BEGIN` → down-SQL → удаление строки из `drizzle.__drizzle_migrations` → `COMMIT` только на нём (при ошибке — `ROLLBACK` на том же соединении, соединение всегда освобождается). Несопоставленные записи журнала — ошибка, а не молчаливый пропуск. Откат разрешён только для БД `*_test` (для остальных — только с явным `ALLOW_DB_ROLLBACK=confirm`). Подробности — [`packages/db/README.md`](packages/db/README.md).
- **Тесты:** `pnpm test:db` — 57 интеграционных тестов на реальном PostgreSQL 18.7: применение/повторное применение/частичный и полный откат, атомарность отката и освобождение соединений, сопоставление журнала, seed, `source_id NOT NULL`/`RESTRICT`, CHECK `guide_version_items` P1–P7/N1–N13, CHECK `checklist_items`, составной FK снимка, составные FK историй наград, `character_choices`, исторические ссылки, неизменяемость, статусная машина, доказательность claims.

## Аутентификация владельца (этап 1, T-103)

- **Модель:** один владелец, вход по email + паролю; публичная регистрация отсутствует, Passkey/WebAuthn не реализован (ADR-0018, ADR-0027, ADR-0034).
- **Пароль:** Argon2id (`@node-rs/argon2` 2.2.2), `memoryCost=19456` КиБ, `timeCost=2`, `parallelism=1`, `outputLen=32`; в `accounts.password_hash` хранится PHC-строка; для несуществующего email выполняется фиктивная проверка (выравнивание времени), ответ всегда `invalid_credentials`.
- **Сессии:** случайный токен 256 бит; в БД (`sessions.token_hash`) хранится только SHA-256; cookie `stalcraft_session` — `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` в production, срок 7 суток; проверка срока действия, отзыв при logout, повторное использование отозванного/истёкшего токена отклоняется.
- **CSRF:** HMAC-SHA256-токен (`<expires>.<nonce>.<signature>`, TTL 12 часов) с секретом `AUTH_SECRET` (обязателен, ≥ 32 байт); передаётся полем формы `csrfToken` или заголовком `x-csrf-token`; дополнительно проверяется `Origin`/`Host`.
- **Защита от перебора (PostgreSQL):** таблица `auth_login_attempts` (миграция `0011_auth_rate_limits`); скользящее окно 15 минут — до 5 неудач на email и 20 на IP; при превышении `429` + `Retry-After`; успешный вход очищает неудачи по email. IP берётся только из доверенного заголовка, явно заданного в `AUTH_TRUSTED_PROXY_IP_HEADER` (`x-real-ip` или `cf-connecting-ip`), который обязан очищать/перезаписывать доверенный reverse proxy; `x-forwarded-for` не доверяется. Без этой настройки IP считается неизвестным (IP-лимит не применяется, лимит по email сохраняется).
- **Bootstrap владельца:** только локальный CLI `pnpm auth:bootstrap` (без HTTP-endpoint). Email/пароль запрашиваются интерактивно или берутся из `OWNER_EMAIL`/`OWNER_PASSWORD` на время запуска; транзакция с advisory-lock и проверкой `count(*) = 0` не позволяет создать второго владельца; повторный запуск завершается `OWNER_ALREADY_EXISTS`. После создания аккаунта bootstrap закрыт; на `/login` без владельца показывается подсказка запустить CLI.
- **Защита маршрутов:** `apps/web/proxy.ts` (Next.js 16, оптимистичная проверка cookie: страницы → редирект на `/login?next=...`, API → `401 JSON`) + обязательная проверка сессии по БД в серверных компонентах/route handlers; публичны `/login`, `/api/auth/*` (с собственной проверкой) и зарезервированный `/api/health`; `/login` всегда доступен (без циклов редиректов). Matcher исключает только конкретные системные/статические пути (`_next/static`, `_next/image`, `_next/webpack-hmr`, `favicon.ico`, `robots.txt`, `sitemap.xml`) — страницы и API с точкой в URL (`/guide/v1.2/...`, `/api/v1/export.json`) защищены.
- **Маршруты:** `POST /api/auth/login` (JSON или HTML-форма), `POST /api/auth/logout` (требует сессию и CSRF), `GET /api/auth/me` (требует сессию), страницы `/login` и защищённая `/`. Регистрации нет (`/api/auth/register` → 404).
- **Логи:** JSON-события без паролей, токенов, хешей, cookie, `AUTH_SECRET` и email/IP; запрещённые ключи принудительно отбрасываются в `logAuthEvent()`.
- **Окружение:** добавьте в `.env` `AUTH_SECRET` (≥ 32 байт); `AUTH_TRUSTED_PROXY_IP_HEADER` задаётся только при работе за доверенным reverse proxy (см. `.env.example`).

## Стек (проверено 2026-12-16)

- **Runtime:** Node.js 26.15.x LTS — текущая поддерживаемая линия проекта (`engines.node >= 26.15.0 <27`, зафиксировано в `.nvmrc`/`.node-version`; Node.js 24 текущей конфигурацией не поддерживается)
- **Приложение:** Next.js 16 Active LTS (16.5.x), React 19, TypeScript 6.0.3 (совместимость с Next.js 16.5.2 подтверждена проверками T-109: `next dev`, `next build`, `typecheck`; переход на TS 7 — только отдельным решением после проверки), Tailwind CSS 4
- **Данные:** PostgreSQL 18 (18.7), Drizzle ORM 0.45.4 + `pg` 8.23.1, pg-boss (единственная очередь — на PostgreSQL; подключается в T-108), S3-совместимое хранилище
- **Аутентификация:** Argon2id (`@node-rs/argon2` 2.2.2), серверные сессии, CSRF на HMAC-SHA256, Zod 4.6.7, rate limit в PostgreSQL (`auth_login_attempts`)
- **Карта:** MapLibre GL JS (движок), источник карты — отдельная сущность с лицензией и атрибуцией
- **API:** REST `/api/v1` + Zod + OpenAPI; тесты — Vitest 5, Playwright 1.66
- **Доступ (MVP):** один владелец, email + пароль, приватный доступ; Passkey и гостевой просмотр — в будущем

Точные версии фиксируются в lockfile и обновляются через Renovate/Dependabot; подробности и обоснование — в `docs/ARCHITECTURE.md` §1.1 и ADR-0014, ADR-0028.

## Базовые принципы

1. **Не выдумывать игровые данные.** Любой факт об игре попадает в базу только вместе с источником и статусом достоверности.
2. **Источники сохраняются.** У каждой записи о задании, награде, тайнике и т. п. есть ссылка на источник и снимок (snapshot) на дату получения; подтверждение без доказательства запрещено.
3. **Проверенное отделено от предположений.** В интерфейсе и в данных явно различаются подтверждённые сведения, данные сообщества и гипотезы.
4. **Прогресс персонажей изолирован.** Чек-листы, выборы и открытые награды хранятся отдельно для каждого персонажа.
5. **Старые версии гайдов не удаляются.** Контент версионируется (ревизии сущностей, включая связи и условия, а также кампании наград), а версия гайда хранит неизменяемый снимок содержимого: патчи не меняют уже опубликованные гайды.
6. **Пользовательские данные не теряются.** Экспорт, резервное копирование и обратимость миграций — обязательная часть каждого изменения схемы БД.
7. **Изменения — только через ветку и Pull Request.** Прямые изменения `main` без разрешения владельца запрещены. Примечание: на текущем плане GitHub ветка `main` технически не защищена (`protected: false`, rulesets недоступны — ADR-0029), поэтому правило действует как организационный контроль.

## Первая версия (MVP)

Один владелец, приватный доступ (email + пароль), несколько профилей персонажей (сталкер/бандит, четыре фракционные ветки), без многопользовательских ролей; гостевой просмотр и Passkey — в будущем (см. `ARCHITECTURE.md` §8, ADR-0018, ADR-0027).

## Рабочий процесс

- Основная ветка: `main` (изменения только через PR и согласование владельца; техническая защита ветки на текущем плане GitHub недоступна — см. ADR-0029).
- Каждая задача — отдельная ветка (`docs/...`, `feat/...`, `fix/...`) и Pull Request.
- После каждого этапа обновляются `docs/AI_HANDOFF.md` и `docs/PROJECT_STATUS.md`.
- Независимая проверка результата выполняется через GitHub (файлы, коммиты, PR, тесты).

## Лицензия и правовая заметка

Проект — неофициальный фанатский компаньон. Права на игру, её название, изображения и иные материалы принадлежат их правообладателям. Игровые скриншоты и данные используются в справочных целях; условия распространения ассетов и источников карт уточняются отдельно (см. `docs/PROJECT_BRIEF.md` и ADR-0012/ADR-0019).
