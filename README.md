# STALCRAFT 100% COMPANION

Веб-приложение — компаньон для полного (100%) прохождения **STALCRAFT: X**: пошаговые гайды по сюжетным и побочным заданиям, ветвления диалогов и последствия выборов, тайники и коллекционные предметы с привязкой к интерактивной карте, центр бесплатных наград и промокодов, мониторинг изменений игры и персональный чек-лист прохождения для каждого персонажа.

> **Статус:** этап 0 завершён — архитектура ревизии 4 утверждена владельцем (ADR-0014…ADR-0028, ADR-0030…ADR-0033 — `accepted`), PR #1 объединён в `main` (merge commit `b31fd4c156`). Этап 1: T-101 и T-109 объединены в `main` (PR #2, merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), T-102 объединена в `main` (PR #3, merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`), T-103 объединена в `main` (PR #4, merge commit `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`), T-104 объединена в `main` (PR #5, merge commit `781a6d0f7e81f15d9578c38368efa53923dc3d6f`), T-105 объединена в `main` (PR #6, merge commit `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`), T-106 объединена в `main` (PR #7, merge commit `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`). Задача T-107 (unit/integration/E2E тесты) реализована в ветке `feat/step-1-testing-infrastructure` (PR ожидает ревью). Игровые модули ещё не добавлены; игровых данных нет (кроме служебного seed-источника `manual_owner_observation`).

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
Dockerfile                    — multi-stage сборка образов web (Next.js standalone) и worker
compose.yaml                  — локальный стек: web, worker, postgres (18), minio
docker/minio/Dockerfile       — сборка MinIO из официального архива исходников (закреплённый релиз)
apps/
  web/        @stalcraft/web     — Next.js 16.5.2 (App Router), React 19.3.1: вход владельца, базовый layout, health-check, страница-заглушка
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
pnpm test:core          # все тесты @stalcraft/core (unit + интеграционные на PostgreSQL 18)
pnpm test:web           # все Vitest-тесты @stalcraft/web (unit + HTTP-интеграционные, PostgreSQL 18)
pnpm test:unit          # быстрые unit-тесты без PostgreSQL (core + web)
pnpm test:integration   # интеграционные тесты на реальной PostgreSQL 18 (db → core → web HTTP)
pnpm test:e2e           # браузерные E2E-тесты Playwright (Chromium) на реальной PostgreSQL 18
pnpm test               # полный набор: unit → integration → e2e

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

## Health-check и базовый layout (этап 1, T-104)

- **`GET /api/health`** — публичный endpoint без сессии (разрешён в `apps/web/proxy.ts` через `PUBLIC_HEALTH_PATH`, остальные маршруты не ослаблены). Проверяет реальное подключение к PostgreSQL запросом `SELECT 1` через `checkDatabaseHealth()` (`@stalcraft/db/client`): выделенное короткоживущее соединение `pg.Client` с pg-native таймаутами (`connectionTimeoutMillis`, серверный `statement_timeout`, `query_timeout`) и принудительным `client.end()` по общему дедлайну 3 с; общий пул приложения не используется, поэтому таймаут не оставляет зависших запросов/соединений и не влияет на остальные запросы. При успехе — `200` и `{"status":"ok"}`; при недоступной БД или таймауте — `503` и `{"status":"error"}`. Всегда `Cache-Control: no-store`. Не раскрывает адрес/имя БД, SQL, текст исключения, stack trace, версии сервера, секреты и иные внутренние сведения; в логах — только нейтральное событие `health_check_failed` без деталей.
- **Базовый layout** (`apps/web/app/layout.tsx`): `lang="ru"`, сохранены metadata и тёмная тема; шапка с названием проекта, область основного содержимого, адаптивные отступы; без фиктивных разделов и неработающих ссылок.
- **Главная страница** (`apps/web/app/page.tsx`): по-прежнему доступна только после проверки сессии через `validateSessionToken` (без сессии → редирект на `/login`); показывает назначение приложения, статус разработки, сообщение о том, что игровые модули ещё разрабатываются, данные вошедшего владельца и рабочую форму выхода с CSRF. Поведение `/login`, logout, сессий и CSRF не изменялось.
- **Тесты:** `pnpm test:web` — 28 Vitest-тестов (10 unit-тестов чистых helper'ов и 18 HTTP-интеграционных тестов на production-сборке Next.js, включая health-check (200/`no-store`/публичность без cookie и с невалидной cookie), отказ БД (`503`, нейтральный JSON, отсутствие утечек в теле и логах на отдельном сервере с недоступной БД), таймаут зависшего подключения (fake PostgreSQL: зависший `SELECT 1` и молчащий startup — `503` в пределах времени, сокеты закрыты, повторы не накапливают соединения), layout/заглушку и сохранность logout/CSRF. Интеграционные наборы на PostgreSQL 18.7: **87** тестов (57 db + 12 core + 18 web), unit-наборы без БД: **34** теста, E2E Playwright: **8** сценариев (подробнее — раздел «Тестирование»).

## Docker Compose (локальный запуск, этап 1, T-106)

`compose.yaml` поднимает стек из пяти сервисов: **`migrate`** (одноразовое применение миграций БД), **`web`** (Next.js standalone из `apps/web`), **`worker`** (`node apps/worker/src/index.ts`), **`postgres`** (`postgres:18`, постоянный volume `postgres_data`) и **`minio`** (S3-совместимое хранилище, постоянный volume `minio_data`). Внешних брокеров (Redis/RabbitMQ) нет: очередь в будущем — pg-boss поверх PostgreSQL (T-108).

```bash
cp .env.example .env              # локальные значения-заглушки; при необходимости поправьте
docker compose config --quiet     # проверка конфигурации
docker compose up --build         # сборка образов и запуск всех сервисов
docker compose up --build -d      # то же в фоне
docker compose ps                 # статус и healthcheck
docker compose logs -f web worker # логи сервисов
docker compose logs migrate       # логи применённых миграций (одноразовый сервис)
docker compose down               # остановить и удалить контейнеры (данные в volumes сохраняются)
docker compose down -v            # остановить и УДАЛИТЬ локальные volumes (сброс данных PostgreSQL/MinIO)
```

- **Порты (по умолчанию, настраиваются в `.env`):** web — `http://localhost:3000`, PostgreSQL — `localhost:5432`, MinIO S3 API — `http://localhost:9000`, MinIO Console — `http://localhost:9001`. Все опубликованные порты привязаны к `127.0.0.1` (доступны только с локальной машины и не видны другим устройствам локальной сети). Внутри Compose-сети сервисы обращаются к БД по имени `postgres` (`DATABASE_URL=postgresql://…@postgres:5432/…`), к MinIO — по имени `minio` (`http://minio:9000`), а не через `localhost`.
- **Переменные Compose (`.env`):** `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PORT`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `MINIO_API_PORT`, `MINIO_CONSOLE_PORT`, `WEB_PORT`, `AUTH_SECRET`. Все значения в `.env.example` — **локальные заглушки, не для production**; реальный `.env` в Git не коммитится (`.gitignore`).
- **Миграции БД (автоматически):** одноразовый сервис **`migrate`** (Dockerfile target `migrate`: workspace-зависимости + исходники + `packages/db/drizzle`) ждёт `postgres` (`condition: service_healthy`) и выполняет `pnpm db:migrate`, завершаясь с кодом `0` только при успешном применении миграций. **`web`** запускается только после успешного завершения `migrate` (`depends_on: migrate: condition: service_completed_successfully`) и после `postgres: service_healthy`. Поэтому обычный `docker compose up --build` сам подготавливает чистую БД — ручной `pnpm db:migrate` для Docker Compose не требуется. Повторный запуск после `docker compose down` (без `-v`) безопасен: Drizzle распознаёт уже применённые миграции и не применяет их повторно. Миграции не выполняются внутри `web` и не запускаются параллельно из нескольких сервисов. `worker` пока не использует БД/миграции (скелет до T-108), поэтому зависимость от `migrate` ему не добавлена — он ждёт только `postgres` (`service_healthy`).
- **Healthchecks и зависимости:** PostgreSQL — `pg_isready`; MinIO — `curl -fsS http://127.0.0.1:9000/minio/health/live`; web — `GET /api/health` (Node `fetch`); `migrate` и `worker` ждут `postgres` (`condition: service_healthy`); `web` ждёт `postgres` (`service_healthy`) и `migrate` (`service_completed_successfully`).
- **Первый владелец:** регистрация через UI отсутствует. После запуска PostgreSQL создайте владельца одноразово с хоста (нужны Node.js/pnpm): `DATABASE_URL="postgresql://stalcraft:<POSTGRES_PASSWORD>@localhost:5432/<POSTGRES_DB>" pnpm auth:bootstrap` (интерактивно или через `OWNER_EMAIL`/`OWNER_PASSWORD`), затем откройте `http://localhost:3000/login`. Логин/пароль БД и порт — из `.env` (по умолчанию `stalcraft` / `change-me-local-postgres` / `5432`).
- **MinIO:** официальные образы и бинарники MinIO больше не распространяются (Docker Hub `minio/minio` → 404, dl.min.io → 410 Gone), поэтому `docker/minio/Dockerfile` собирает закреплённый релиз `RELEASE.2025-10-15T17-29-55Z` (commit `9e49d5e7…`) из официального архива исходников с проверкой SHA-256. Первая сборка MinIO занимает несколько минут.
- **Worker:** скелет воркера теперь остаётся запущенным (keep-alive + graceful shutdown по SIGTERM/SIGINT), чтобы контейнер не завершался сразу; pg-boss и реальные задания появятся в T-108.
- **`next.config.ts`:** добавлен `output: "standalone"` — Docker-образ web содержит только standalone-сервер Next.js (`node apps/web/server.js`); обычные `pnpm build` / `pnpm start` / тесты продолжают работать.
- **CI:** в job `typecheck-build` добавлена проверка `docker compose config --quiet` (без сборки образов).

## Тестирование (этап 1, T-107)

Тесты разделены на три независимых набора; каждый можно запускать отдельно и в любом порядке — тесты не зависят от остатков предыдущих запусков (интеграционные наборы и E2E каждый раз пересоздают схему в одноразовой БД `*_test`).

| Набор | Команда | Что входит | Нужна PostgreSQL 18 |
|---|---|---|---|
| Unit | `pnpm test:unit` | `packages/core/tests/unit` (24 теста: Argon2id, CSRF, Zod-валидация, логирование без секретов, helpers сессионных токенов) и `apps/web/tests/unit` (10 тестов: `sanitizeNextPath`, `isSameOrigin`, доверенный IP-заголовок, cookie options) | Нет |
| Integration | `pnpm test:integration` | `pnpm test:db` (57 тестов БД: миграции, откат, ограничения, неизменяемость), `packages/core/tests/integration` (12 тестов: bootstrap владельца и CLI, вход и rate limit, сессии, деактивация аккаунта, защита тестовой БД), `apps/web/tests/integration` (18 HTTP-тестов на production-сборке Next.js) | Да (`TEST_DATABASE_URL`, имя БД заканчивается на `_test`) |
| E2E | `pnpm test:e2e` | Playwright 1.66.0 + Chromium, `apps/web/e2e/auth.spec.ts` (6 тестов, 8 сценариев: редирект неавторизованного с `/`, поля `/login`, неверные учётные данные, успешный вход и доступ к защищённой главной, выход и потеря доступа, публичный `/api/health`) | Да (`TEST_DATABASE_URL` или `DATABASE_URL`, имя БД `*_test`) |
| Полный | `pnpm test` | `test:unit` → `test:integration` → `test:e2e` | Да |

- **Совместимость команд:** `pnpm test:db`, `pnpm test:core` (unit + integration пакета `@stalcraft/core`) и `pnpm test:web` (unit + integration `@stalcraft/web`) сохранены.
- **Unit-набор изолирован от БД:** тесты не импортируют `pg`/подключение к PostgreSQL и проходят без переменных `DATABASE_URL`/`TEST_DATABASE_URL` (в CI job `unit` они явно сбрасываются).
- **E2E:** перед запуском `apps/web/e2e/prepare-database.ts` (Node.js 26, нативный TypeScript) проверяет, что имя БД заканчивается на `_test`, очищает схему, применяет все 12 миграций и создаёт одноразового тестового владельца (`e2e-owner@example.invalid`, пароль-заглушка только для тестов — не реальный секрет). Затем Playwright поднимает production-сервер `next start` на `http://localhost:3107` с тестовой БД и фиксированным тестовым `AUTH_SECRET`, выполняет сценарии в Chromium и останавливает сервер. Требуется предварительная сборка `pnpm build` (или запуск после `pnpm test:integration`). В CI браузер ставится командой `pnpm --filter @stalcraft/web exec playwright install --with-deps chromium`.
- **Локальный запуск E2E:** `pnpm build && pnpm test:e2e` при заполненном `.env` (`TEST_DATABASE_URL` на PostgreSQL 18, имя `*_test`).

## CI (этап 1, T-105, обновлён в T-107)

Workflow: [`.github/workflows/ci.yml`](.github/workflows/ci.yml). Триггеры — `pull_request` в `main` и `push` в `main`; права `contents: read`; параллельные запуски одной ветки отменяются (`concurrency`). Секреты не используются: PostgreSQL-сервис эфемерный, внутри CI включена `trust`-аутентификация только для localhost-контейнера; в репозитории нет реальных паролей/токенов.

| Job | Что проверяет |
|---|---|
| `typecheck-build` | `docker compose config --quiet`; `pnpm install --frozen-lockfile`; проверка версий (Node.js 26.15.x из `.nvmrc`, pnpm 12.29.0, Next.js 16.5.2); `pnpm typecheck`; `pnpm build` |
| `unit` | `pnpm install --frozen-lockfile`; `unset DATABASE_URL TEST_DATABASE_URL`; `pnpm test:unit` — быстрые unit-тесты без PostgreSQL (24 core + 10 web) |
| `migrate-check` (PostgreSQL 18) | сервис-контейнер `postgres:18` с health-check; ожидание готовности и проверка `postgresMajor = 18` через `pnpm db:verify`; `pnpm db:check`; проверка дрейфа схемы (`drizzle-kit generate` не должен менять `packages/db/drizzle`); `pnpm db:migrate` на чистой БД; сверка `appliedMigrations` с числом записей `_journal.json` |
| `integration` (PostgreSQL 18) | сервис-контейнер `postgres:18`; готовность и версия PG; `pnpm test:integration` — наборы `test:db` (57), core integration (12), `test:web` integration (18, production `next build` + `next start`) на реальной PostgreSQL 18 |
| `e2e` (Playwright + PostgreSQL 18) | сервис-контейнер `postgres:18` (БД `stalcraft_e2e_test`); готовность и версия PG; `playwright install --with-deps chromium`; `pnpm build`; `pnpm test:e2e` — подготовка тестовой БД (12 миграций + одноразовый владелец) и 8 браузерных сценариев; при падении — загрузка `playwright-report`/`test-results` как artifact |
| `docker-smoke` (Docker Compose, PostgreSQL 18, MinIO) | `docker compose config --quiet`; `docker compose up --build -d`; ожидание успешного завершения одноразового сервиса `migrate` (exit 0), проверка наличия таблицы `accounts` и что число применённых миграций в `drizzle.__drizzle_migrations` равно числу записей `_journal.json`; ожидание `healthy` для PostgreSQL, MinIO и web; `GET /api/health` → `200 {"status":"ok"}` и `GET /login` → `200`; worker запущен и залогировал `startup`; запись в PostgreSQL (`ci_smoke_persistence`) и объект в MinIO через реальный S3 API (`curl --aws-sigv4`, bucket/object PUT + GET); `docker compose down` без `-v` + `docker compose up -d`, повторное ожидание успешного `migrate` (идемпотентность: число миграций не изменилось, `accounts` на месте), `healthy` и проверка сохранности записи PostgreSQL и S3-объекта; при ошибке — логи `docker compose logs`; всегда — `docker compose down -v --remove-orphans` |

**Lint:** ESLint/Prettier в проекте ещё не настроены (задача T-108), поэтому фиктивной lint-проверки в CI нет. Для подключения потребуется: ESLint 9 + `@eslint/js` + `typescript-eslint` (и правила для Next/React), конфигурация `eslint.config.*`, скрипт `pnpm lint` и отдельный шаг/джоб в workflow. **Тестовые jobs:** `unit` (без БД), `integration` (PostgreSQL 18, бывший `tests`), `e2e` (Playwright + PostgreSQL 18) — падение любого обязательного набора валит CI.

Локальный эквивалент CI (нужна PostgreSQL 18 и заполненный `.env`):

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm db:check
pnpm --filter @stalcraft/db generate   # не должен менять packages/db/drizzle
pnpm db:migrate                        # на чистой БД (DATABASE_URL)
pnpm db:verify                         # postgresMajor: 18, appliedMigrations = числу миграций
pnpm test:unit                         # без PostgreSQL
pnpm test:integration                  # db + core + web HTTP на TEST_DATABASE_URL (*_test)
pnpm test:e2e                          # Playwright + Chromium на TEST_DATABASE_URL (*_test)
```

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
