# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-16 (этап 1 — приватная аутентификация одного владельца, T-103)
**Текущий этап:** 1 — каркас проекта, приватный доступ и CI
**Ветка:** `feat/step-1-owner-auth` (от `main` `2f0d9c5aa427c4834a75d703a377cfe2d923012d`) → PR [#4](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/4) в `main` (открыт, ожидает ревью ChatGPT; не смержен)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 — `accepted`; PR #1 объединён (`b31fd4c156`), PR #2 объединён (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), PR #3 объединён (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`). Для T-103 добавлен **ADR-0034** (статус `proposed` — реализовано в PR #4, ожидает ревью и утверждения владельца).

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
| PostgreSQL 18 + Drizzle + схема БД (T-102) | ✅ Готово (PR #3 объединён) | 59 таблиц + 11 миграций, seed, 57 интеграционных тестов БД; замечание ревью по атомарности rollback исправлено |
| Приватная аутентификация владельца (T-103) | 🟡 Выполнено, на ревью (PR #4) | Argon2id, серверные сессии (хеш токена в БД), cookie HttpOnly/Secure/SameSite=Lax, CSRF (HMAC), rate limit в PostgreSQL (`auth_login_attempts`, миграция `0011`) с доверенным IP только из настроенного proxy-заголовка, `/login`, `proxy.ts` (узкий matcher), `/api/auth/{login,logout,me}`, одноразовый CLI bootstrap; 82 интеграционных теста на PostgreSQL 18; замечания ревью PR #4 (доверие к IP, matcher) исправлены |
| Код игровых модулей | ⛔ Не начат | Только каркас и заглушки; игровых данных нет |
| `/api/health`, CI, Docker, pg-boss | ⛔ Не начаты | Задачи T-104…T-108 — следующие в этапе 1 |
| GitHub-инфраструктура | ✅ Настроена | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager |
| Техническая защита `main` | ⚠️ Отсутствует | API: `protected: false`; действует организационный контроль (ADR-0029) |

## Этап 0 — завершён

- Ревизия 4 архитектуры согласована ChatGPT и утверждена владельцем; PR #1 объединён в `main` (merge commit `b31fd4c156`).
- ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.

## Этап 1: объединённые PR

- **PR #2** (`feat/step-1-monorepo-skeleton`, merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`) — T-101 (каркас монорепозитория) и T-109 (проверка тулинга), три раунда точечных исправлений по ревью.
- **PR #3** (`feat/step-1-postgres-drizzle`, merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`) — T-102: PostgreSQL 18 + Drizzle, 59 таблиц, 11 миграций + down-миграции, seed `manual_owner_observation`, 52 → 57 интеграционных тестов; в ветке также исправлено блокирующее замечание ревью по атомарности `rollbackMigrations()` (коммит `cc564d9`: выделенное соединение `pool.connect()`, `BEGIN`/down-SQL/`DELETE`/`COMMIT` только через `connection.query()`, `ROLLBACK` на том же соединении, `release()` в `finally`, проверка сопоставления журнала, 5 новых тестов атомарности).

## Что сделано в T-103 (PR #4)

### Часть 1 — анализ безопасности и зафиксированные решения

До реализации проверены `accounts` (`email citext UNIQUE`, `password_hash NOT NULL`, `display_name`, `region_code`, `is_active`, `last_login_at`, timestamps) и `sessions` (`account_id` FK cascade, `token_hash UNIQUE`, `expires_at`, `ip`, `user_agent`, `created_at`). Пробелы в `DATA_MODEL.md`/ADR (механизм bootstrap, параметры Argon2id, TTL/атрибуты cookie, CSRF, хранилище rate limit, способ защиты маршрутов в Next.js 16) зафиксированы вместе с предложенными решениями в **ADR-0034** (`docs/DECISIONS.md`, статус `proposed` — ждёт утверждения владельца). В `docs/DATA_MODEL.md` §2 добавлена таблица `auth_login_attempts` (миграция `0011_auth_rate_limits`), игровая модель не менялась.

Ключевые решения:
- **Bootstrap владельца** — только локальный CLI `pnpm auth:bootstrap`, без HTTP-endpoint и без публичной регистрации; транзакция с `pg_advisory_xact_lock` + `count(*) = 0` исключает второго владельца (в т.ч. при параллельных запусках); после создания аккаунта повторный запуск завершается `OWNER_ALREADY_EXISTS`; секреты не хардкодятся и не логируются.
- **Пароль** — Argon2id (`@node-rs/argon2` 2.2.2): `memoryCost=19456` КиБ, `timeCost=2`, `parallelism=1`, `outputLen=32`; PHC-строка в `accounts.password_hash`; фиктивная проверка для несуществующего email; единый ответ `invalid_credentials`.
- **Сессии** — 256-битный случайный токен, в БД только SHA-256 (`sessions.token_hash`); cookie `stalcraft_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` в production, 7 суток); проверка `expires_at` и `is_active`; истёкшие сессии удаляются; logout удаляет строку сессии; отозванный/истёкший токен нельзя использовать повторно.
- **CSRF** — stateless HMAC-SHA256 токен `<expires>.<nonce>.<signature>` (TTL 12 ч) с обязательным `AUTH_SECRET` (≥ 32 байт, fail closed), передаётся полем `csrfToken` или заголовком `x-csrf-token`; дополнительно проверяется `Origin`/`Host`.
- **Защита от перебора (PostgreSQL)** — `auth_login_attempts` (`id`, `email citext`, `ip`, `attempted_at`); скользящее окно 15 минут: 5 неудач на email, 20 на IP; `429` + `Retry-After`; проверка и запись в одной транзакции с advisory-lock; успешный вход очищает неудачи по email; старые записи (> 24 ч) удаляются лениво. IP берётся только из заголовка, явно заданного в `AUTH_TRUSTED_PROXY_IP_HEADER` (`x-real-ip` или `cf-connecting-ip`), который обязан очищать/перезаписывать доверенный reverse proxy; `x-forwarded-for` не доверяется; без настройки IP неизвестен (IP-лимит не применяется, лимит по email сохраняется).
- **Защита маршрутов** — `apps/web/proxy.ts` (Next.js 16 заменил `middleware` на `proxy`, всегда Node.js runtime): оптимистичная проверка cookie (страницы → `/login?next=...`, API → `401 JSON`), публичны `/login`, `/api/auth/*` (собственные проверки) и зарезервированный `/api/health`; фактическая проверка сессии по БД в серверных компонентах/route handlers; `/login` всегда доступен, при валидной сессии редиректит на `/` — циклы редиректов исключены. Matcher исключает только конкретные системные/статические пути (`_next/static`, `_next/image`, `_next/webpack-hmr`, `favicon.ico`, `robots.txt`, `sitemap.xml`); широкое исключение `.*\..*` удалено, поэтому страницы и API с точкой в URL (`/guide/v1.2/quest.1`, `/api/v1/export.json`) проходят через Proxy и защищены.
- **Логи** — JSON-события без паролей, токенов, хешей, cookie, `AUTH_SECRET`, email/IP; `logAuthEvent()` отбрасывает запрещённые ключи.

### Часть 2 — реализация

- **`packages/core`**: `auth/password.ts` (Argon2id hash/verify, dummy verify), `auth/csrf.ts` (HMAC-токены, `getAuthSecret`), `auth/sessions.ts` (`createSession`, `validateSession`, `revokeSessionByToken/ById`, SHA-256 токена), `auth/owner.ts` (`bootstrapOwner`, `hasOwnerAccount`, `OwnerAlreadyExistsError`), `auth/login.ts` (`authenticateWithPassword` с rate limit и сессией), `auth/validation.ts` (Zod: email, пароль 12–1024, displayName), `auth/logging.ts`, `scripts/bootstrap-owner.ts` (CLI с интерактивным скрытым вводом пароля или `OWNER_EMAIL`/`OWNER_PASSWORD`).
- **`packages/shared`**: константы аутентификации (имя cookie, TTL, лимиты, параметры Argon2id, пути).
- **`apps/web`**: `proxy.ts`; `lib/auth.ts` (ленивый singleton БД, загрузка корневого `.env` для локальной разработки, CSRF/Origin/next-path/cookie helpers, `getClientIp` — только доверенный заголовок из `AUTH_TRUSTED_PROXY_IP_HEADER` с валидацией IPv4/IPv6, без доверия к `x-forwarded-for`); `app/api/auth/login/route.ts` (JSON и HTML-форма, 303-редиректы, generic ошибки), `app/api/auth/logout/route.ts` (CSRF + отзыв сессии + очистка cookie), `app/api/auth/me/route.ts` (сессия → аккаунт или 401); `app/login/page.tsx` (публичная страница входа, без регистрации; при отсутствии владельца — подсказка о `pnpm auth:bootstrap`), `app/page.tsx` (защищённая заглушка с email/displayName и формой выхода), стили форм; `next.config.ts` — `serverExternalPackages: ["@node-rs/argon2", "pg"]`.
- **Миграция `0011_auth_rate_limits`** (+ down `drizzle/down/0011_auth_rate_limits.down.sql`, журнал на 12 записей, снимок `0011_snapshot.json`): таблица `auth_login_attempts`, индексы `(email, attempted_at DESC)` и `(ip, attempted_at DESC)`. Всего 60 таблиц, 12 миграций. Тесты БД обновлены под новые счётчики и ролбэк `0011`.
- **Окружение:** `.env.example` дополнен `AUTH_SECRET` (плейсхолдер) и комментарием про `pnpm auth:bootstrap`; реальные значения в Git не попадают.

### Исправления по ревью PR #4

1. **Доверие к IP в rate limit (`apps/web/lib/auth.ts`):** `getClientIp()` больше не читает `x-forwarded-for` и произвольные заголовки. Введена явная модель доверенного reverse proxy: IP принимается только из одного заголовка, заданного в `AUTH_TRUSTED_PROXY_IP_HEADER` (`x-real-ip` или `cf-connecting-ip`), который доверенный ingress обязан очищать/перезаписывать; `x-forwarded-for` не принимается как доверенный. Значение валидируется как одиночный IPv4/IPv6-литерал (`node:net.isIP`, без списков/портов). Если переменная не задана или невалидна — IP считается неизвестным (`null`), IP-лимит не применяется, лимит по email сохраняется; локальная разработка работает без настройки. IP не логируется. В `.env.example` добавлен закомментированный `AUTH_TRUSTED_PROXY_IP_HEADER`.
2. **Matcher Proxy (`apps/web/proxy.ts`):** удалено широкое исключение `.*\..*`; исключаются только конкретные системные/статические пути: `_next/static`, `_next/image`, `_next/webpack-hmr`, `favicon.ico`, `robots.txt`, `sitemap.xml`. Страницы и API с точкой в URL (`/guide/v1.2/quest.1`, `/api/v1/export.json`) проходят через Proxy и защищены; поведение `/login`, `/api/auth/*`, `/api/health` и отсутствие циклов редиректов сохранены.
3. **Новые тесты (`apps/web/tests/auth-http.test.ts`):** защищённая страница и API с точкой без сессии (редирект с `next` / `401`), прохождение через Proxy с валидной сессией (404 от Next, не редирект/401), публичный доступ к `favicon.ico`; доверенный IP из `x-real-ip` сохраняется в БД, а `x-forwarded-for` игнорируется; 20 неудач с одного доверенного IP при ротации `x-forwarded-for` → `429` (обход невозможен), другой доверенный IP не затронут; без доверенного заголовка `ip = NULL` и лимит по email сохраняется (6-я попытка → `429` даже при меняющемся `x-forwarded-for`); production-сервер без `AUTH_TRUSTED_PROXY_IP_HEADER` игнорирует `x-forwarded-for`/`x-real-ip`/`cf-connecting-ip` (`ip = NULL`); в логах нет IP и email. ADR-0034 обновлён (статус оставлен `proposed`).

### Тестирование (реальный PostgreSQL 18.7)

- `packages/db/tests` — **57/57** (миграции/откат/атомарность/целостность; обновлены под 12 миграций и 60 таблиц).
- `packages/core/tests/auth.test.ts` — **11/11**: конкурентный bootstrap (ровно один владелец), отказ второго владельца, CLI bootstrap (создание, отказ при повторном запуске, отсутствие пароля в выводе), Argon2id PHC-формат и соль, вход с верным паролем (хеш токена в БД, `last_login_at`), неверный пароль и несуществующий email (единый `invalid_credentials`, попытки в БД), rate limit по email (5 неудач → `rate_limited`, восстановление после окна), rate limit по IP (20 неудач) и очистка неудач после успеха, активная/истёкшая/отозванная сессия и повторное использование отозванного токена, CSRF (подпись/подмена/срок/секрет), гигиена логов (нет паролей/токенов/хешей/секретов, запрещённые ключи отбрасываются).
- `apps/web/tests/auth-http.test.ts` — **14/14** против production-сборки Next.js (`next build` + `next start`): защита приватных маршрутов без сессии (редирект страниц с `next`, `401` для API), `/login` публичен и без регистрации (`/api/auth/register` → 404, `/register` → редирект), вход с верным паролем (Set-Cookie `HttpOnly; SameSite=Lax; Secure; Path=/`, доступ к `/` и `/api/auth/me`, редирект `/login` → `/` при валидной сессии), неверный пароль/неизвестный email (generic 401, без cookie), CSRF (нет/неверный токен, чужой `Origin`, logout без CSRF не отзывает сессию), истёкшая сессия (401/редирект), logout (отзыв, очистка cookie, повторное использование старого токена → 401), rate limit (`429` + `Retry-After`), HTML-форма входа/выхода (303-редиректы), отсутствие паролей/токенов/хешей/секрета/IP/email в логах сервера; защита URL с точкой через Proxy; доверенный IP только из настроенного заголовка (игнорирование `x-forwarded-for`, невозможность обхода IP-лимита, `ip = NULL` без настройки).
- Итого **82/82** теста на PostgreSQL 18.7 (57 db + 11 core + 14 web).

## Фактически выполненные проверки T-103

Окружение: Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, React **19.3.1**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`, БД `stalcraft_test`), `@node-rs/argon2` **2.2.2**, `zod` **4.6.7**, Drizzle ORM **0.45.4**, Drizzle Kit **0.31.11**, драйвер `pg` **8.23.1**, `tsx` 4.23.16, Vitest 5.1.2.

| Проверка | Команда | Результат |
|---|---|---|
| Lockfile | `pnpm install --frozen-lockfile` | ✅ lockfile актуален |
| Typecheck всех пакетов | `pnpm typecheck` | ✅ exit 0 (включая `@stalcraft/core`, `@stalcraft/web`, `@stalcraft/db`) |
| Production-сборка | `pnpm build` | ✅ маршруты `/`, `/login`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/me`; `ƒ Proxy (Middleware)` |
| Консистентность миграций | `pnpm db:check` | ✅ «Everything's fine» |
| Дрейф схемы | `pnpm --filter @stalcraft/db generate` | ✅ «No schema changes, nothing to migrate» |
| Тесты БД | `pnpm test:db` | ✅ 2 файла, **57/57** |
| Тесты ядра | `pnpm test:core` | ✅ **11/11** |
| HTTP-тесты web | `pnpm test:web` | ✅ **14/14** (production Next server) |
| Все тесты | `pnpm test` | ✅ **82/82** (db → core → web последовательно) |
| `main` не изменялся напрямую | GitHub API `commits/main` | ✅ head `2f0d9c5aa427c4834a75d703a377cfe2d923012d` (merge PR #3) |

## Запланированные (ещё не выполненные) задачи

- Этап 1: T-104 (`/api/health`, базовый layout, страница-заглушка), T-105 (CI GitHub Actions, включая PostgreSQL 18, migrate-check, тесты аутентификации), T-106 (Docker Compose), T-107 (базовые unit/integration/smoke E2E), T-108 (линтер/форматтер + pg-boss и `job_runs`).
- Таблицы, отложенные до соответствующих этапов: `media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`.
- Будущие проверки БД T-307/T-608; бэкапы/restore (T-802).
- Утверждение владельцем **ADR-0034** (после ревью PR #4).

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
| Компрометация пароля владельца / перебор | Среднее | Argon2id (19 MiB, t=2), rate limit в PostgreSQL (5/email, 20/IP за 15 мин), нет публичной регистрации, generic-ошибки, фиктивная проверка для неизвестного email |
| Кража сессии/CSRF | Среднее | Токен только в HttpOnly/Secure/SameSite=Lax cookie, в БД только SHA-256, срок 7 суток, отзыв при logout; CSRF HMAC + Origin/Host; `AUTH_SECRET` fail closed |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |
| Совместимость TS 6.0.3 / Node 26 / Next 16.5 | ✅ Снят | Проверено фактически в T-109: `next dev`, `next build`, `typecheck` успешны; TS 7 не требуется |
| Расползание объёма (12 крупных модулей) | Среднее | Этапность, MVP одного владельца, критерии выхода, `FEATURE_MATRIX.md` |

## Следующий шаг

ChatGPT проверяет PR #4 (T-103: анализ безопасности/ADR-0034, Argon2id, сессии, CSRF, rate limit в PostgreSQL, `/login`, `proxy.ts`, CLI bootstrap, миграция `0011`, 82 теста; исправления по ревью PR #4 — доверенный IP и узкий matcher Proxy). После ревью и merge PR #4 — следующая задача этапа 1: T-104 (`/api/health`, базовый layout, страница-заглушка), затем T-105…T-108.
