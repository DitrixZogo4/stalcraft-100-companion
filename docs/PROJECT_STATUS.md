# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-16 (этап 1 — `/api/health`, базовый layout и главная страница-заглушка, T-104)
**Текущий этап:** 1 — каркас проекта, приватный доступ и CI
**Ветка:** `feat/step-1-health-layout` (от `main` `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`) → PR [#5](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/5) в `main` (открыт, ожидает ревью ChatGPT; не смержен)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 — `accepted`; PR #1 объединён (`b31fd4c156`), PR #2 объединён (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), PR #3 объединён (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`), PR #4 объединён (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`). ADR-0034 остаётся `proposed` до отдельного решения владельца.

## Сводка

| Направление | Статус | Комментарий |
|---|---|---|
| Проектная документация | ✅ Готово (ревизия 4 утверждена) | README + 10 документов в `docs/`; этап 0 завершён; ADR-0034 предложен |
| Архитектура | ✅ Утверждена (ревизия 4) | Модульный монолит Next.js 16 + PostgreSQL 18 + воркер на pg-boss |
| Модель данных | ✅ Утверждена (ревизия 4) + дополнение T-103 | 60 таблиц: 59 из T-102 + операционная `auth_login_attempts` (ADR-0034) |
| Система достоверности источников | ✅ Спроектирована и утверждена | Уровни S0–S4, статусы claim, seed `manual_owner_observation`; ограничения БД реализованы в T-102 |
| План автообновления | ✅ Спроектирован и утверждён | Мониторинг → дифф → impact → ревью → новая версия гайда; `job_runs` (T-108/этап 7) |
| План тестирования и бэкапов | ✅ Спроектированы и утверждены | Unit/contract/integration/data-quality/immutability/E2E/restore |
| Каркас монорепозитория (T-101) | ✅ Готово (PR #2 объединён) | `apps/web`, `apps/worker`, `packages/*`, pnpm workspace + lockfile, строгий TS |
| Совместимость тулинга (T-109) | ✅ Подтверждена фактически (PR #2 объединён) | Node 26.15.0, pnpm 12.29.0, Next.js 16.5.2, React 19.3.1, TypeScript 6.0.3 |
| PostgreSQL 18 + Drizzle + схема БД (T-102) | ✅ Готово (PR #3 объединён) | 59 таблиц + 11 миграций, seed, интеграционные тесты БД; атомарность rollback исправлена |
| Приватная аутентификация владельца (T-103) | ✅ Готово (PR #4 объединён) | Argon2id, серверные сессии, cookie HttpOnly/Secure/SameSite=Lax, CSRF (HMAC), rate limit в PostgreSQL (`auth_login_attempts`, миграция `0011`) с доверенным IP из настроенного proxy-заголовка, `/login`, `proxy.ts` (узкий matcher), `/api/auth/{login,logout,me}`, одноразовый CLI bootstrap |
| `/api/health`, базовый layout, заглушка (T-104) | 🟡 Выполнено, на ревью (PR #5) | Публичный `GET /api/health` (`SELECT 1` на выделенном соединении с pg-native таймаутами и принудительным закрытием, 200 `{status:"ok"}` / 503 `{status:"error"}`, `Cache-Control: no-store`, без утечек деталей и зависших запросов); базовый layout с шапкой; защищённая главная с заглушкой и logout/CSRF; 86 интеграционных тестов на PostgreSQL 18; замечание ревью PR #5 по таймауту исправлено |
| Код игровых модулей | ⛔ Не начат | Только каркас и заглушки; игровых данных нет |
| CI, Docker, pg-boss | ⛔ Не начаты | Задачи T-105…T-108 — следующие в этапе 1 |
| GitHub-инфраструктура | ✅ Настроена | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager |
| Техническая защита `main` | ⚠️ Отсутствует | API: `protected: false`; действует организационный контроль (ADR-0029) |

## Этап 0 — завершён

- Ревизия 4 архитектуры согласована ChatGPT и утверждена владельцем; PR #1 объединён в `main` (merge commit `b31fd4c156`).
- ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.

## Этап 1: объединённые PR

- **PR #2** (`feat/step-1-monorepo-skeleton`, merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`) — T-101 (каркас монорепозитория) и T-109 (проверка тулинга).
- **PR #3** (`feat/step-1-postgres-drizzle`, merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`) — T-102: PostgreSQL 18 + Drizzle, 59 таблиц, 11 миграций + down-миграции, seed `manual_owner_observation`, интеграционные тесты; атомарность `rollbackMigrations()` исправлена (коммит `cc564d9`).
- **PR #4** (`feat/step-1-owner-auth`, merge commit `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`) — T-103: приватная аутентификация владельца (Argon2id, серверные сессии, CSRF, rate limit в PostgreSQL, `/login`, `proxy.ts`, CLI bootstrap, миграция `0011_auth_rate_limits`). В ветке также исправлены замечания ревью (коммит `2faf8e8`): доверенный IP только из `AUTH_TRUSTED_PROXY_IP_HEADER` (`x-real-ip`/`cf-connecting-ip`, без доверия `x-forwarded-for`), matcher Proxy исключает только конкретные системные/статические пути.

## Что сделано в T-104 (PR #5)

1. **Health endpoint `GET /api/health`** (`apps/web/app/api/health/route.ts`):
   - публичный, без авторизации: `apps/web/proxy.ts` пропускает его через `PUBLIC_HEALTH_PATH`; остальные маршруты и их защита не менялись;
   - проверяет реальное подключение к PostgreSQL запросом `SELECT 1` через `checkDatabaseHealth()` (`@stalcraft/db/client`): выделенное короткоживущее соединение `pg.Client` с pg-native таймаутами (`connectionTimeoutMillis` — connect/startup, серверный `statement_timeout` — отмена запроса на стороне PostgreSQL, `query_timeout` — ожидание ответа) и общим предохранителем, который по дедлайну 3 с вызывает `client.end()` (принудительно закрывает сокет при активном запросе/подключении); общий пул приложения не используется и остальные запросы не затрагиваются;
   - при успехе — HTTP `200` и `{"status":"ok"}`; при недоступной БД/ошибке — HTTP `503` и `{"status":"error"}` (любые исключения перехватываются, необработанных ошибок нет);
   - всегда устанавливает `Cache-Control: no-store`;
   - не раскрывает наружу адрес/имя БД, SQL, текст исключения, stack trace, версии сервера, секреты и внутренние сведения; в логах только нейтральное событие `{"service":"stalcraft-web","event":"health_check_failed"}` без деталей; публичных диагностических endpoints не добавлено.
2. **Базовый layout** (`apps/web/app/layout.tsx`, `apps/web/app/globals.css`):
   - сохранены `lang="ru"`, metadata (`title: APP_NAME`, `description`) и тёмная тема;
   - добавлен общий каркас: `app-shell`, шапка с названием проекта и коротким подзаголовком, область основного содержимого, адаптивные отступы (`clamp`, медиазапрос для узких экранов);
   - без фиктивных разделов, игровых данных, неработающих ссылок и декоративных функций; структура готова для будущих модулей.
3. **Главная страница** (`apps/web/app/page.tsx`):
   - по-прежнему доступна только после успешной проверки сессии через `validateSessionToken` (без сессии → `redirect("/login")`);
   - показывает назначение приложения, статус разработки и сообщение, что игровые модули ещё разрабатываются;
   - сохраняет данные вошедшего владельца (displayName, email) и рабочую форму выхода `POST /api/auth/logout` со скрытым CSRF-токеном;
   - поведение `/login`, logout, сессий и CSRF не изменялось.
4. **Тесты** (`apps/web/tests/auth-http.test.ts`, 14 → 17):
   - `GET /api/health` без cookie → `200`, `Cache-Control: no-store`, JSON `{"status":"ok"}`, без Set-Cookie; остаётся публичным и с невалидной cookie;
   - отказ БД: отдельный production-сервер с недоступным `DATABASE_URL` → `503`, `Cache-Control: no-store`, JSON `{"status":"error"}`, тело не содержит адрес/порт/имя БД, логин/пароль, `ECONNREFUSED`, SQL, stack trace; в логах сервера нет секретов;
   - layout и заглушка: с валидной сессией `/` отдаёт `app-shell`/`app-header`, название, «Статус разработки», сообщение о разработке игровых модулей, email/displayName владельца, форму выхода с CSRF; logout без CSRF → `403` (сессия жива), с CSRF → `200` и сессия отозвана (`/api/auth/me` → `401`);
   - существующие тесты подтверждают: `/` без сессии → редирект на `/login`, приватные маршруты защищены, login/logout/CSRF/сессии работают как прежде.
   - Итого **86** интеграционных тестов на PostgreSQL 18.7: 57 db + 11 core + 18 web.
5. **Документация:** `docs/TASKS.md` (T-103 → `done` с merge commit PR #4 `9a073b53…`, T-104 → `review`), `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `README.md`. ADR не менялись; новых ADR не потребовалось.

### Исправление по ревью PR #5 (таймаут health-check)

**Замечание:** `Promise.race()` с таймаутом 3 с не отменял исходный `db.pool.query("select 1")` — при зависшем подключении запрос оставался ожидающим внутри пула, и повторные health-check могли накапливать такие запросы.

**Исправлено:** в `packages/db/src/client.ts` добавлена `checkDatabaseHealth()` (`HEALTH_CHECK_TIMEOUT_MS = 3000`), использующая выделенное короткоживущее соединение `pg.Client` (общий пул и его архитектура не изменялись) с возможностями `pg` 8.23.1: `connectionTimeoutMillis` (таймаут TCP-подключения и startup-handshake, pg уничтожает сокет), `statement_timeout` (PostgreSQL сам отменяет запрос на сервере — зависшего backend-запроса не остаётся), `query_timeout` (клиентский таймаут чтения при зависшем сервере) и общий таймер, вызывающий `client.end()` по дедлайну (в pg `end()` принудительно уничтожает сокет, если запрос ещё активен); `client.end()` всегда вызывается в `finally`, фоновые ошибки клиента перехватываются no-op `error`-листенером. Маршрут `GET /api/health` вызывает `checkDatabaseHealth()`; внешний контракт сохранён: `200 {"status":"ok"}` / `503 {"status":"error"}`, `Cache-Control: no-store`, без внутренних данных в ответе и логах (только `health_check_failed`).

**Новый тест (`apps/web/tests/auth-http.test.ts`, +1 → 18):** fake PostgreSQL-сервер (raw TCP, протокол pg): (1) завершает startup-handshake и не отвечает на `SELECT 1` — health возвращает `503` за ~3 с (в пределах 6 с), `queryReceived >= 1`, после ответа все сокеты закрыты, повторный запрос не накапливает соединения (`totalConnections = 2`, `openSockets = 0`); (2) принимает TCP, но молчит на startup — `503` в пределах времени, сокеты закрыты; в логах сервера нет деталей ошибок/URL/имени БД. Существующие тесты health/БД/авторизации/сессий/CSRF сохранены; итого **86/86** тестов (57 db + 11 core + 18 web).

## Фактически выполненные проверки T-104

Окружение: Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, React **19.3.1**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`, БД `stalcraft_test`), `@node-rs/argon2` **2.2.2**, `zod` **4.6.7**, Drizzle ORM **0.45.4**, Drizzle Kit **0.31.11**, драйвер `pg` **8.23.1**, `tsx` 4.23.16, Vitest 5.1.2.

| Проверка | Команда | Результат |
|---|---|---|
| Lockfile | `pnpm install --frozen-lockfile` | ✅ lockfile актуален |
| Typecheck всех пакетов | `pnpm typecheck` | ✅ exit 0, все пакеты |
| Production-сборка | `pnpm build` | ✅ «Compiled successfully»; маршруты `/`, `/login`, `/api/auth/{login,logout,me}`, **`/api/health`**; `ƒ Proxy (Middleware)` |
| Тесты ядра | `pnpm test:core` | ✅ **11/11** |
| HTTP-тесты web | `pnpm test:web` | ✅ **18/18** (production Next server) |
| Тесты БД | `pnpm test:db` | ✅ 2 файла, **57/57** |
| Все тесты | `pnpm test` | ✅ **86/86** (db → core → web последовательно) |
| Консистентность миграций | `pnpm db:check` | ✅ «Everything's fine» |
| `main` не изменялся напрямую | GitHub API `commits/main` | ✅ head `9a073b53f4aa9671b19452ca2f8d033eb865a9dc` (merge PR #4) |

## Запланированные (ещё не выполненные) задачи

- Этап 1: T-105 (CI GitHub Actions: lint, typecheck, unit, integration с PostgreSQL 18, build, migrate-check), T-106 (Docker Compose), T-107 (базовые unit/integration/smoke E2E), T-108 (линтер/форматтер + pg-boss и `job_runs`).
- Таблицы, отложенные до соответствующих этапов: `media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`.
- Будущие проверки БД T-307/T-608; бэкапы/restore (T-802).
- Отдельное решение владельца по ADR-0034 (статус `proposed`).

## Открытые вопросы (требуют решения владельца)

1. Утвердить ADR-0034 (параметры Argon2id, TTL сессии 7 суток, CSRF TTL 12 ч, лимиты 5/20 за 15 минут, обязательный `AUTH_SECRET`, таблица `auth_login_attempts`).
2. Подтвердить состав фракций и их привязку к сторонам по проверенным источникам.
3. Определить хостинг приложения.
4. Утвердить политику использования скриншотов и источников карт.
5. Утвердить приоритет наполнения контентом после этапа 2.
6. Подтвердить выбор PostgreSQL 18 против PostgreSQL 19.
7. Решить вопрос технической защиты `main` (ADR-0029, T-904).
8. Отдельным решением утвердить или отклонить оставшиеся `proposed` ADR: ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012.

## Риски

| Риск | Влияние | Митигация |
|---|---|---|
| Устаревание данных после патчей | Высокое | Мониторинг источников, `needs_review`, ревизии + снимки гайдов, исторические ссылки на ревизии |
| Недостоверные данные сообщества | Высокое | Уровни источников, `DISPUTED`, запрет подтверждений без доказательств (триггер БД), ограничение `manual_owner_observation` |
| Блокировка/ограничение источников при парсинге | Среднее | Соблюдение robots.txt/лимитов, адаптеры с ретраями, ручной ввод |
| Потеря пользовательского прогресса | Высокое | Экспорт, бэкапы, restore-тесты, явные down-миграции и проверка отката тестами |
| Правовые ограничения по ассетам и картам | Среднее | `map_sources` с лицензией/атрибуцией, собственные скриншоты |
| Сложность модели ревизий и снимков | Среднее | Чёткие инварианты, immutability-тесты, триггеры БД |
| Компрометация пароля владельца / перебор | Среднее | Argon2id (19 MiB, t=2), rate limit в PostgreSQL (5/email, 20/IP за 15 мин), нет публичной регистрации, generic-ошибки, доверенный IP только из настроенного proxy-заголовка |
| Кража сессии/CSRF | Среднее | Токен только в HttpOnly/Secure/SameSite=Lax cookie, в БД только SHA-256, срок 7 суток, отзыв при logout; CSRF HMAC + Origin/Host; `AUTH_SECRET` fail closed |
| Утечка внутренних данных через health-check | Низкое | Публичный `GET /api/health` возвращает только `{status:"ok"|"error"}` и `Cache-Control: no-store`, без деталей БД/ошибок/версий; в логах нейтральное событие |
| Зависшие запросы/соединения при health-check | Низкое | Выделенный `pg.Client` с `connectionTimeoutMillis`, серверным `statement_timeout`, `query_timeout` и принудительным `end()` по дедлайну; общий пул не затрагивается; проверено тестом с зависшим fake PostgreSQL |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |
| Совместимость TS 6.0.3 / Node 26 / Next 16.5 | ✅ Снят | Проверено фактически в T-109: `next dev`, `next build`, `typecheck` успешны; TS 7 не требуется |
| Расползание объёма (12 крупных модулей) | Среднее | Этапность, MVP одного владельца, критерии выхода, `FEATURE_MATRIX.md` |

## Следующий шаг

ChatGPT проверяет PR #5 (T-104: `GET /api/health`, базовый layout, главная страница-заглушка, тесты health/layout, синхронизация документации; исправление ревью — ограничение времени health-check без зависших запросов/соединений). После ревью и merge PR #5 — следующая задача этапа 1: T-105 (CI GitHub Actions: lint, typecheck, unit, integration с PostgreSQL 18, build, migrate-check), затем T-106…T-108.
