# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-16 (этап 1 — `/api/health`, базовый layout и главная страница-заглушка, T-104; исправлено замечание ревью PR #5 по таймауту health-check)
**Этап:** 1 — каркас проекта, приватный доступ и CI (T-101, T-109, T-102, T-103 объединены в `main`; T-104 — на ревью; T-105…T-108 впереди)
**Ветка:** `feat/step-1-health-layout` (от `main` `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`)
**Pull Request:** [#5](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/5) — `feat/step-1-health-layout` → `main` (открыт, ожидает ревью ChatGPT; не смержен)

## 1. Что выполнено

### 1.1. Health endpoint `GET /api/health`

Файл: `apps/web/app/api/health/route.ts`.

- **Публичность:** endpoint доступен без сессии. Он уже был явно разрешён в `apps/web/proxy.ts` через `PUBLIC_HEALTH_PATH` (`/api/health`); proxy и защита остальных маршрутов не изменялись. Публичных диагностических endpoints сверх `/api/health` нет.
- **Проверка БД:** `GET` вызывает `checkDatabaseHealth()` из `@stalcraft/db/client` (`packages/db/src/client.ts`, `HEALTH_CHECK_TIMEOUT_MS = 3000`): создаётся выделенное короткоживущее соединение `pg.Client` (общий пул приложения не используется) с `SELECT 1` и pg-native ограничениями времени — `connectionTimeoutMillis` (connect + startup handshake), серверный `statement_timeout` (PostgreSQL сам отменяет запрос, backend-запрос не остаётся висеть), `query_timeout` (клиентский таймаут чтения при зависшем сервере), плюс общий предохранитель на 3 с, вызывающий `client.end()` (в pg при активном запросе/подключении принудительно уничтожает сокет); `client.end()` всегда вызывается в `finally`, фоновые ошибки клиента перехватываются no-op `error`-листенером. `Promise.race` без отмены запроса больше не используется; таймаут не оставляет зависших запросов/сокетов и не занимает ресурсы общего пула.
- **Ответы:** при успехе — HTTP `200`, JSON `{"status":"ok"}`; при любой ошибке (недоступная БД, ошибка подключения, отсутствие/некорректный `DATABASE_URL`, таймаут) — HTTP `503`, JSON `{"status":"error"}`. Любые исключения перехватываются в `GET` — необработанных ошибок и утечек нет.
- **Заголовки:** оба ответа всегда содержат `Cache-Control: no-store`; `dynamic = "force-dynamic"` исключает статическую оптимизацию.
- **Отсутствие утечек:** тело ответа содержит только `status`; наружу не попадают адрес/имя БД, SQL, текст исключения, stack trace, версии сервера, секреты или иные внутренние сведения. В логах при ошибке — только нейтральное событие `{"service":"stalcraft-web","event":"health_check_failed"}` без текста ошибки и параметров подключения.

### 1.2. Базовый layout и главная страница

- **`apps/web/app/layout.tsx`:** сохранены `lang="ru"`, `metadata` (`title: APP_NAME`, `description`) и тёмная тема. Добавлен минимальный общий каркас: `app-shell` (flex-колонка на всю высоту), шапка `app-header` с названием проекта (`APP_NAME`) и коротким подзаголовком, область основного содержимого `app-content`. Без навигации, фиктивных разделов, неработающих ссылок и декоративных функций.
- **`apps/web/app/globals.css`:** добавлены стили каркаса (`.app-shell`, `.app-header`, `.app-header-inner`, `.app-brand`, `.app-subtitle`, `.app-content`), карточек главной (`.hero-card`, `.eyebrow`, `.lead`, `.info-card`) и адаптивные отступы (`clamp`, медиазапрос `max-width: 640px`); существующая тёмная палитра и стили форм/страницы входа сохранены.
- **`apps/web/app/page.tsx`:** остаётся защищённой — читает cookie сессии, проверяет её через `validateSessionToken` (существующая проверка по БД), без сессии → `redirect("/login")`. Показывает назначение приложения (100% прохождение STALCRAFT: X: гайды, ветвления диалогов, карта, награды, чек-лист), блок «Статус разработки» (этап 1: инфраструктура работает; игровые модули ещё разрабатываются, гайдов/заданий/карты/наград пока нет), данные вошедшего владельца (`displayName`, `email`) и рабочую форму выхода `POST /api/auth/logout` со скрытым CSRF-токеном (`CSRF_FIELD_NAME`).
- Поведение `/login`, logout, сессий и CSRF не изменялось; проверка сессии осталась прежней (`validateSessionToken`).

### 1.3. Исправление по ревью PR #5 (таймаут health-check)

**Замечание:** прежняя реализация использовала `Promise.race()` с таймаутом 3 с, но не отменяла исходный `db.pool.query("select 1")` — при зависшем подключении запрос оставался ожидающим внутри пула, повторные health-check могли накапливать такие запросы.

**Исправлено:** добавлена `checkDatabaseHealth()` в `packages/db/src/client.ts` на выделенном `pg.Client` с pg-native таймаутами (`connectionTimeoutMillis`, `statement_timeout`, `query_timeout`) и общим дедлайном через `client.end()`; общий пул и его архитектура не изменялись, остальные запросы не затронуты. Внешний контракт `/api/health` сохранён: `200 {"status":"ok"}` / `503 {"status":"error"}`, `Cache-Control: no-store`, без внутренних данных в ответе и логах.

**Новый тест (`apps/web/tests/auth-http.test.ts`, +1 → 18):** fake PostgreSQL-сервер на raw TCP: (1) режим `stall-query` — завершает startup-handshake (AuthenticationOk, ParameterStatus, BackendKeyData, ReadyForQuery), получает `SELECT 1` (`queryCount >= 1`) и не отвечает; health возвращает `503` за ~3 с (проверяется `>= 1500` и `< 6000` мс), после ответа все сокеты закрыты (`openSockets = 0`), повторный запрос не накапливает соединения (`totalConnections = 2`, `openSockets = 0`); (2) режим `silent` — TCP принимается, startup не отвечает; `503` в пределах времени, сокеты закрыты; в логах сервера только `health_check_failed` без деталей ошибок/URL/имени БД. Существующие тесты успешного health, `ECONNREFUSED`, авторизации, сессий и CSRF сохранены.

### 1.4. Тесты (реальный PostgreSQL 18.7) — 86/86

- **`apps/web/tests/auth-http.test.ts` — 18/18** (было 14, добавлено 3 теста T-104 + 1 тест таймаута по ревью, против production-сборки `next build` + `next start`):
  1. `GET /api/health` без cookie → `200`, `Cache-Control: no-store`, JSON `{"status":"ok"}`, без Set-Cookie; с невалидной cookie тоже `200` (публичность, без редиректа/401).
  2. Отказ БД: отдельный production-сервер (`startNextServer`) с `DATABASE_URL`, указывающим на закрытый локальный порт → `GET /api/health` возвращает `503`, `Cache-Control: no-store`, JSON `{"status":"error"}`; тело ответа не содержит `postgres`, `127.0.0.1`, порт, имя БД, пароль, `ECONNREFUSED`, `select`, `stack`, `password`, `database`; в логах сервера нет секретов/имени БД/ошибки подключения. Для старта такого сервера `waitForServer`/`startNextServer` получили параметры `probePath` и `acceptStatus` (проба `/api/health`, принимается любой HTTP-ответ).
  3. Layout/заглушка: вход → `GET /` с валидной сессией → `200`, HTML содержит `app-shell`, `app-header`, название, «Статус разработки», «Игровые модули ещё разрабатываются», email/displayName владельца, форму выхода с CSRF-токеном; logout без CSRF → `403` (сессия остаётся валидной, `/api/auth/me` → `200`), logout с CSRF → `200` и `/api/auth/me` → `401`.
  - Таймаут зависшего PostgreSQL: fake TCP-сервер (режимы `stall-query` и `silent`) — `503` в пределах времени, `queryCount >= 1` в режиме зависшего `SELECT 1`, сокеты закрыты после ответа, повторы не накапливают соединения (`openSockets = 0`), в логах нет деталей ошибок/URL/имени БД.
  - Существующие тесты по-прежнему покрывают: `/` без сессии → редирект на `/login`, `401` для приватных API, login/logout/CSRF/сессии/rate limit/доверенный IP/узкий matcher Proxy и отсутствие секретов/IP/email в логах.
- **`packages/core/tests/auth.test.ts` — 11/11** (без изменений).
- **`packages/db/tests` — 57/57** (без изменений).
- Итого **86/86** тестов на PostgreSQL 18.7 (57 db + 11 core + 18 web).

### 1.5. Документация

- `docs/TASKS.md`: T-103 → `done` с merge commit PR #4 `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`; T-104 → `review` (реализовано в ветке `feat/step-1-health-layout`, PR #5).
- `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `README.md`: актуализированы (PR #4 объединён; убраны устаревшие утверждения об открытом PR #4; описаны health endpoint, его публичность, отсутствие утечек, layout/заглушка, тесты 86/86; добавлен раздел об исправлении таймаута health-check).
- ADR не изменялись; новых ADR не потребовалось (health-check соответствует `ARCHITECTURE.md` §11/§14 и существующему `PUBLIC_HEALTH_PATH`, layout/страница — T-104 без архитектурных изменений). ADR-0034 остаётся `proposed`.

## 2. Какие файлы созданы / изменены (PR #5)

| Файл | Действие | Назначение |
|---|---|---|
| `apps/web/app/api/health/route.ts` | создан | Публичный `GET /api/health`: `checkDatabaseHealth()`, 200/503, `Cache-Control: no-store`, нейтральные ответы и логи |
| `packages/db/src/client.ts` | изменён | `checkDatabaseHealth()` / `HEALTH_CHECK_TIMEOUT_MS`: выделенный `pg.Client` с pg-native таймаутами и принудительным `end()` (по ревью PR #5) |
| `apps/web/app/layout.tsx` | изменён | Базовый каркас: `app-shell`, шапка с названием, `app-content`; сохранены `lang="ru"`, metadata, тёмная тема |
| `apps/web/app/page.tsx` | изменён | Защищённая главная: назначение приложения, статус разработки, сообщение о разработке игровых модулей, владелец, logout с CSRF |
| `apps/web/app/globals.css` | изменён | Стили каркаса/карточек/адаптивности без изменения тёмной палитры |
| `apps/web/tests/auth-http.test.ts` | изменён | +4 HTTP-теста (health 200/no-store/публичность, 503 при недоступной БД без утечек, таймаут зависшего fake PostgreSQL без зависших сокетов, layout/заглушка/logout/CSRF); параметры `probePath`/`acceptStatus` для тестового сервера |
| `README.md`, `docs/TASKS.md`, `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md` | изменены | Актуализация статуса (PR #4 объединён, T-104 на ревью), описание health/layout/тестов |

Секреты, `.env`, игровые данные, новые миграции, CI, Docker, pg-boss, аутентификация/CSRF-изменения в PR #5 отсутствуют. `main` напрямую не изменялся.

## 3. Какие решения приняты

- **Health-check использует существующий DB client** (`getDb()` из `apps/web/lib/auth.ts`), без новой инфраструктуры и без новых публичных endpoints.
- **Таймаут health-check** — `checkDatabaseHealth()` на выделенном `pg.Client` с `connectionTimeoutMillis` + `statement_timeout` + `query_timeout` и общим дедлайном через `client.end()`; общий пул не затрагивается, зависших запросов/сокетов не остаётся; `Promise.race` без отмены не используется.
- **Нейтральные ответы и логи:** только `{"status":"ok"|"error"}` и событие `health_check_failed` без деталей; никаких версий/имён БД/SQL/исключений.
- **Проверка отказа БД в тестах** — без mock: отдельный production-сервер Next.js с `DATABASE_URL` на закрытый порт; это проверяет реальное поведение route handler, включая отсутствие утечек в теле и логах.
- **Layout минимальный:** шапка + контент + адаптивные отступы; никаких фиктивных разделов/ссылок/игровых данных; структура готова для будущих модулей.
- **Новых ADR нет:** T-104 не меняет архитектуру; ADR-0034 не менялся и остаётся `proposed`.

## 4. Проверки: что реально выполнено

Окружение: Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, React **19.3.1**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`, БД `stalcraft_test`), `@node-rs/argon2` **2.2.2**, `zod` **4.6.7**, Drizzle ORM **0.45.4**, Drizzle Kit **0.31.11**, драйвер `pg` **8.23.1**, `tsx` 4.23.16, Vitest 5.1.2.

| Команда | Результат |
|---|---|
| `pnpm install --frozen-lockfile` | ✅ lockfile актуален |
| `pnpm typecheck` | ✅ exit 0, все пакеты |
| `pnpm build` | ✅ «Compiled successfully»; маршруты `ƒ /`, `ƒ /login`, `ƒ /api/auth/login`, `ƒ /api/auth/logout`, `ƒ /api/auth/me`, `ƒ /api/health`; `ƒ Proxy (Middleware)` |
| `pnpm test:core` | ✅ 1 файл, **11/11** |
| `pnpm test:web` | ✅ 1 файл, **18/18** (production Next server) |
| `pnpm test:db` | ✅ 2 файла, **57/57** |
| `pnpm test` | ✅ **86/86** (db → core → web последовательно) |
| `pnpm db:check` | ✅ «Everything's fine» |
| `main` не изменялся напрямую | ✅ head `main` = `9a073b53f4aa9671b19452ca2f8d033eb865a9dc` (merge PR #4); изменения T-104 — только в ветке `feat/step-1-health-layout` |

### Запланировано (не выполнено)

- T-105 (CI GitHub Actions: lint, typecheck, unit, integration с PostgreSQL 18, build, migrate-check), T-106 (Docker Compose), T-107 (базовые unit/integration/smoke E2E), T-108 (линтер/форматтер, pg-boss + `job_runs`).
- T-307/T-608 (будущие CHECK), отложенные таблицы (`media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`), бэкапы/restore (T-802).

## 5. Что осталось / открытые вопросы

1. PR #5 ожидает ревью ChatGPT; merge выполняет владелец. PR #4 объединён в `main` (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`).
2. Отдельное решение владельца по ADR-0034 (статус `proposed`).
3. `main` технически не защищена (`protected: false`, ADR-0029) — решение владельца (T-904).
4. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.
5. PostgreSQL 18 против 19; хостинг; верификация источников; привязка фракций к сторонам; политика скриншотов/карт; `min_level`, Passkey и многократные награды вне v1.

## 6. Что требует проверки ChatGPT (ревью PR #5)

1. **Границы объёма:** только `/api/health`, базовый layout, главная страница-заглушка, тесты и документация; нет новых миграций, CI (T-105), Docker Compose (T-106), pg-boss/`job_runs` (T-108), игровых данных, публичных диагностических endpoints; `main` не изменялся; PR #5 не смержен.
2. **Health endpoint:** публичный без сессии (через существующий `PUBLIC_HEALTH_PATH` в proxy), проверяет реальный PostgreSQL `SELECT 1` через `checkDatabaseHealth()` на выделенном `pg.Client` с pg-native таймаутами и принудительным `end()` (без `Promise.race`, без зависших запросов/сокетов и без занятия общего пула); `200 {"status":"ok"}` / `503 {"status":"error"}`; `Cache-Control: no-store`; нейтральные ответы и логи; отсутствие утечек адреса/имени БД, SQL, исключений, stack trace, версий, секретов; отсутствие необработанных исключений; защита остальных маршрутов не ослаблена.
3. **Layout и главная:** сохранены `lang="ru"`, metadata, тёмная тема; шапка с названием, область контента, адаптивные отступы; нет фиктивных разделов/ссылок/игровых данных; главная защищена `validateSessionToken`, без сессии редирект на `/login`; показаны назначение, статус разработки, сообщение о разработке игровых модулей, данные владельца, рабочая форма выхода с CSRF; поведение `/login`, logout, сессий и CSRF не изменено.
4. **Тесты:** HTTP-тесты проверяют поведение (health 200/no-store/публичность, 503 при недоступной БД на отдельном сервере без утечек в теле и логах, таймаут зависшего fake PostgreSQL с проверкой закрытия сокетов и отсутствия накопления соединений, layout/заглушка/logout/CSRF), а не только строки кода; итого 86/86 на реальном PostgreSQL 18.7.
5. **Документация:** T-103 → `done` с merge commit PR #4 `9a073b53…`; T-104 → `review`; убраны устаревшие утверждения об открытом PR #4; зафиксированы поведение/публичность health endpoint и отсутствие утечек; новых ADR нет, ADR-0034 остаётся `proposed`.

## 7. Какой следующий шаг

1. ChatGPT проверяет PR #5; замечания (если есть) вносятся в ветку `feat/step-1-health-layout`.
2. Владелец выполняет merge PR #5 в `main`.
3. Следующая задача этапа 1 — **T-105**: CI GitHub Actions (lint, typecheck, unit, integration с PostgreSQL 18, build, migrate-check). Затем T-106…T-108.
4. До merge PR #5 новые задачи не начинаются; `main` напрямую не изменяется.
