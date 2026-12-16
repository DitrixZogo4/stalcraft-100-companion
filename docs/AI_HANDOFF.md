# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-16 (этап 1 — приватная аутентификация одного владельца, T-103; исправлены замечания ревью PR #4)
**Этап:** 1 — каркас проекта, приватный доступ и CI (T-101, T-109, T-102 объединены в `main`; T-103 — на ревью; T-104…T-108 впереди)
**Ветка:** `feat/step-1-owner-auth` (от `main` `2f0d9c5aa427c4834a75d703a377cfe2d923012d`)
**Pull Request:** [#4](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/4) — `feat/step-1-owner-auth` → `main` (открыт, ожидает ревью ChatGPT; не смержен)

## 1. Что выполнено

### 1.1. Часть 1 — анализ безопасности до реализации (зафиксированные вопросы и решения)

Проверены текущие поля:
- `accounts`: `id uuid PK`, `email citext UNIQUE NOT NULL`, `password_hash text NOT NULL`, `display_name text NOT NULL`, `region_code text NULL` (CHECK `^[A-Z]{2}$`), `is_active boolean NOT NULL DEFAULT true`, `last_login_at timestamptz NULL`, `created_at`/`updated_at NOT NULL`.
- `sessions`: `id uuid PK`, `account_id uuid FK → accounts ON DELETE CASCADE NOT NULL`, `token_hash text UNIQUE NOT NULL`, `expires_at timestamptz NOT NULL`, `ip text NULL`, `user_agent text NULL`, `created_at timestamptz NOT NULL`; индексы `(account_id)`, `(expires_at)`.

`DATA_MODEL.md` и ADR-0018/ADR-0027 задают только «один владелец, email + пароль (Argon2id), серверные сессии», но не определяют: bootstrap владельца, параметры Argon2id, TTL/атрибуты cookie сессии, CSRF, хранилище счётчиков перебора, способ централизованной защиты маршрутов в Next.js 16. Эти вопросы **не решались молча**: они перечислены в **ADR-0034** (`docs/DECISIONS.md`, статус `proposed`, реализовано в PR #4, ожидает ревью и утверждения владельца) вместе с предложенными решениями; в `docs/DATA_MODEL.md` §2 добавлена таблица `auth_login_attempts` (миграция `0011_auth_rate_limits`), игровая модель не менялась.

Принятые и реализованные решения (все — в ADR-0034):
1. **Bootstrap владельца:** только локальный CLI `pnpm auth:bootstrap` (`packages/core/src/scripts/bootstrap-owner.ts`), **без HTTP-endpoint** и без публичной регистрации. Email/пароль вводятся интерактивно (пароль скрыт) или берутся из `OWNER_EMAIL`/`OWNER_PASSWORD` на время запуска; ничего не хардкодится и не логируется. `bootstrapOwner()` в транзакции берёт `pg_advisory_xact_lock('stalcraft_owner_bootstrap')`, проверяет `count(*) = 0` в `accounts` и вставляет владельца с Argon2id-хешем; при наличии любого аккаунта — `OwnerAlreadyExistsError` (в т.ч. при параллельных запусках). Повторный запуск CLI → `OWNER_ALREADY_EXISTS`, exit 1. Публичного bootstrap endpoint нет; на `/login` при отсутствии владельца выводится подсказка запустить CLI.
2. **Argon2id:** `@node-rs/argon2` 2.2.2 (нативные пребилды, проверено на Node.js 26.15.0/Windows), `memoryCost = 19456` КиБ (19 MiB), `timeCost = 2`, `parallelism = 1`, `outputLen = 32`; в `accounts.password_hash` — PHC-строка `$argon2id$v=19$m=19456,t=2,p=1$...`. Политика пароля 12–1024 символов. Для несуществующего/неактивного аккаунта выполняется фиктивная Argon2id-проверка (выравнивание времени); результат всегда один — `invalid_credentials`.
3. **Сессии:** 256-битный случайный токен (`randomBytes(32).toString("base64url")`); в БД хранится только SHA-256 (hex) в `sessions.token_hash`. Cookie `stalcraft_session`: `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` при `NODE_ENV=production`, `expires` через 7 суток (абсолютный TTL). Проверка: поиск по хешу + `accounts.is_active` + `expires_at > now()`; истёкшая сессия удаляется и отклоняется. Logout удаляет строку сессии; повторное использование отозванного/истёкшего токена отклоняется.
4. **CSRF:** stateless HMAC-SHA256 токен `<expires>.<nonce>.<signature>` (TTL 12 часов, `timingSafeEqual`) с секретом `AUTH_SECRET` (обязателен, ≥ 32 байт; при отсутствии/коротком — fail closed `AuthConfigurationError`). Передаётся скрытым полем `csrfToken` или заголовком `x-csrf-token`; проверяется подпись, срок и (при наличии) `Origin` == `Host`. Дополнительной таблицы/колонки не требуется.
5. **Rate limit в PostgreSQL:** таблица `auth_login_attempts` (`id uuid PK`, `email citext NOT NULL`, `ip text NULL`, `attempted_at timestamptz NOT NULL DEFAULT now()`, индексы `(email, attempted_at DESC)`, `(ip, attempted_at DESC)`), миграция `0011_auth_rate_limits` + down. Скользящее окно 15 минут: не более 5 неудач на email и 20 на IP; при превышении — `429` + `Retry-After` без создания сессии. Проверка/запись в одной транзакции с advisory-lock по email/IP; успешный вход очищает неудачи для email; записи старше 24 часов удаляются лениво. **Доверенный IP (уточнено по ревью PR #4):** IP принимается только из одного заголовка, заданного в `AUTH_TRUSTED_PROXY_IP_HEADER` (`x-real-ip` или `cf-connecting-ip`), который доверенный ingress обязан очищать/перезаписывать; `x-forwarded-for` не доверяется; значение валидируется как одиночный IPv4/IPv6-литерал (`node:net.isIP`). Без настройки IP = `null` (IP-лимит не применяется, лимит по email сохраняется); локальная разработка работает без настройки.
6. **Защита маршрутов в Next.js 16:** `apps/web/proxy.ts` (в Next 16 `middleware` переименован в `proxy`, всегда Node.js runtime; проверено по документации из `node_modules/next/dist/docs`). Proxy делает оптимистичную проверку наличия cookie: страницы без cookie → `307` на `/login?next=...`; API (`/api/*`) без cookie → `401 JSON`. Публичны `/login`, `/api/auth/*` (обработчики сами проверяют сессию/CSRF) и зарезервированный `/api/health` (T-104). Фактическая проверка сессии по БД — в серверных компонентах и route handlers (`validateSession`). `/login` всегда доступен, при валидной сессии редиректит на `/`; при невалидной cookie остаётся доступен — циклы редиректов исключены. **Matcher (уточнено по ревью PR #4):** исключаются только конкретные системные/статические пути — `_next/static`, `_next/image`, `_next/webpack-hmr`, `favicon.ico`, `robots.txt`, `sitemap.xml`; широкое исключение всех путей с точкой (`.*\..*`) удалено, поэтому страницы и API с точкой в URL (`/guide/v1.2/quest.1`, `/api/v1/export.json`) проходят через Proxy и защищены.
7. **Логи:** структурированные JSON-события (`auth_login_success`, `auth_login_failed`, `auth_login_rate_limited`, `auth_logout`, `auth_bootstrap_completed/failed`, `auth_internal_error`) без паролей, токенов, хешей, cookie, `AUTH_SECRET`, email/IP; `logAuthEvent()` дополнительно отбрасывает ключи, матчащие `/pass(word)?|token|hash|secret|cookie|authorization/i`.

### 1.2. Реализация (Часть 2)

- **`packages/core`** (`@stalcraft/core`, теперь зависит от `@stalcraft/db`, `@stalcraft/shared`, `@node-rs/argon2`, `zod`):
  - `src/auth/password.ts` — `ARGON2_OPTIONS`, `hashPassword`, `verifyPassword` (fail closed при повреждённом хеше), `verifyDummyPassword`.
  - `src/auth/csrf.ts` — `getAuthSecret`, `createCsrfToken`, `verifyCsrfToken`, `AuthConfigurationError`.
  - `src/auth/sessions.ts` — `generateSessionToken`, `hashSessionToken`, `createSession`, `validateSession` (удаляет истёкшие), `revokeSessionByToken`, `revokeSessionById`.
  - `src/auth/owner.ts` — `hasOwnerAccount`, `bootstrapOwner`, `OwnerAlreadyExistsError`.
  - `src/auth/login.ts` — `authenticateWithPassword`: rate limit (email/IP), поиск аккаунта, Argon2id verify/фиктивная проверка, запись неудачи, создание сессии + `last_login_at`, очистка неудач, структурированные события; всё в транзакции с advisory-lock.
  - `src/auth/validation.ts` — Zod-схемы (`emailSchema`, `passwordSchema`, `bootstrapOwnerInputSchema`, `loginInputSchema`).
  - `src/auth/logging.ts` — `logAuthEvent` с фильтрацией запрещённых ключей.
  - `src/scripts/bootstrap-owner.ts` — CLI `pnpm auth:bootstrap` (интерактивный ввод / env, JSON-вывод без секретов, коды ошибок `OWNER_ALREADY_EXISTS`/`VALIDATION_ERROR`).
- **`packages/shared`** — `src/auth.ts`: `SESSION_COOKIE_NAME="stalcraft_session"`, `CSRF_FIELD_NAME`, `CSRF_HEADER_NAME`, `LOGIN_PATH`, `AUTH_API_PREFIX`, `PUBLIC_HEALTH_PATH`, TTL/лимиты/параметры Argon2id/длины пароля; реэкспорт из `src/index.ts`.
- **`apps/web`** (`@stalcraft/web`, добавлены зависимости `@stalcraft/core`, `@stalcraft/db`, `zod`):
  - `proxy.ts` — защита маршрутов (см. §1.1 п.6); matcher исключает только `_next/static`, `_next/image`, `_next/webpack-hmr`, `favicon.ico`, `robots.txt`, `sitemap.xml` (без широкого исключения путей с точкой).
  - `lib/auth.ts` — `loadRootEnv()` (корневой `.env` для локальной разработки; существующие env не переопределяются), ленивый singleton `getDb()`, `getCsrfToken`, `isCsrfTokenValid`, `validateSessionToken`, `isSameOrigin`, `sanitizeNextPath` (только относительные пути), `getTrustedProxyIpHeader`/`getClientIp` (только доверенный заголовок из `AUTH_TRUSTED_PROXY_IP_HEADER`, валидация IPv4/IPv6, `x-forwarded-for` не доверяется), `getUserAgent`, cookie options (`HttpOnly`, `Secure` в production, `SameSite=Lax`, `Path=/`).
  - `app/api/auth/login/route.ts` — `POST`: JSON или `application/x-www-form-urlencoded`; CSRF + Origin; `authenticateWithPassword`; JSON `200 {ok, account}` / `401 {error:"invalid"}` / `429 {error:"rate_limited"}` + `Retry-After`; форма → `303` на `next` или `/login?error=...`; cookie сессии при успехе; Zod-ошибки → generic `invalid`; внутренние ошибки → `500` без деталей/секретов.
  - `app/api/auth/logout/route.ts` — `POST`: CSRF + Origin до любых действий; без сессии JSON → `401` (форма → `303 /login`); отзыв сессии (`DELETE sessions`), событие `auth_logout`, очистка cookie (`Max-Age=0`), JSON `200 {ok:true}` / форма `303 /login`.
  - `app/api/auth/me/route.ts` — `GET`: сессия по cookie → `200 {account, expiresAt}` или `401 {error:"unauthorized"}`.
  - `app/login/page.tsx` — `force-dynamic`; при валидной сессии `redirect("/")`; форма входа (email, password, скрытые `csrfToken`, `next`), сообщения об ошибках `invalid`/`rate_limited`/`csrf`/`internal`; при отсутствии владельца — подсказка `pnpm auth:bootstrap` (формы нет); ссылок/форм регистрации нет.
  - `app/page.tsx` — `force-dynamic`; проверка сессии по БД, при отсутствии — `redirect("/login")`; показывает displayName/email и форму выхода `POST /api/auth/logout` со скрытым CSRF-токеном.
  - `next.config.ts` — `serverExternalPackages: ["@node-rs/argon2", "pg"]`; `app/globals.css` — стили формы/ошибок/подсказки.
- **Миграция БД:** `packages/db/drizzle/0011_auth_rate_limits.sql` (таблица `auth_login_attempts`, 2 индекса), `drizzle/down/0011_auth_rate_limits.down.sql` (`DROP TABLE IF EXISTS`), обновлены `meta/_journal.json` (12 записей) и `meta/0011_snapshot.json`; `packages/db/src/schema/auth.ts` + экспорт `citext` из `core.ts` + экспорт `./migrations` в `packages/db/package.json`. Всего **60 таблиц**, **12 миграций**; `drizzle-kit check` и `generate` подтверждают отсутствие дрейфа. Тесты БД обновлены: `EXPECTED_TABLE_COUNT=60`, `EXPECTED_MIGRATION_COUNT=12`, частичный/полный откат учитывает `0011`.
- **Окружение:** `.env.example` дополнен `AUTH_SECRET` (плейсхолдер `replace-with-at-least-32-random-bytes-base64url` + команда генерации) и комментарием про `OWNER_EMAIL`/`OWNER_PASSWORD` только на время запуска CLI. Реальные значения и `.env` в Git не попадают.

### 1.3. Исправления по ревью PR #4

**Замечание 1 (доверие к IP в rate limit).** `getClientIp()` в `apps/web/lib/auth.ts` больше не берёт `x-forwarded-for` и произвольные заголовки. Явная модель: оператор задаёт `AUTH_TRUSTED_PROXY_IP_HEADER` = `x-real-ip` (nginx/Caddy/Traefik) или `cf-connecting-ip` (Cloudflare) — заголовок, который доверенный ingress/reverse proxy гарантированно очищает и перезаписывает на каждом запросе. `x-forwarded-for` не принимается как доверенный (прокси часто дополняет список, а не перезаписывает). Значение валидируется как одиночный IPv4/IPv6-литерал (`node:net.isIP`, без запятых/портов, до 64 символов). Если переменная не задана/невалидна — IP = `null`: IP-лимит не применяется, лимит по email (5/15 мин) сохраняется; локальная разработка работает без настройки. IP нигде не логируется. В `.env.example` добавлен закомментированный `AUTH_TRUSTED_PROXY_IP_HEADER`.

**Замечание 2 (слишком широкий matcher Proxy).** В `apps/web/proxy.ts` удалено исключение `.*\..*`; matcher теперь исключает только конкретные системные/статические пути: `_next/static`, `_next/image`, `_next/webpack-hmr`, `favicon.ico`, `robots.txt`, `sitemap.xml`. Страницы и API с точкой в URL (`/guide/v1.2/quest.1`, `/api/v1/export.json`) проходят через Proxy и защищены; поведение `/login`, `/api/auth/*`, `/api/health` и отсутствие циклов редиректов сохранены.

**Новые тесты (`apps/web/tests/auth-http.test.ts`, +4 → 14):**
- защищённая страница с точкой (`/guide/v1.2/quest.1`) без сессии → редирект на `/login?next=...`; API с точкой (`/api/v1/export.json`, GET и POST) без сессии → `401 JSON`; с валидной сессией оба проходят Proxy (404 от Next, не редирект/401); `favicon.ico` остаётся публичным;
- доверенный `x-real-ip` сохраняется в `auth_login_attempts.ip`, а `x-forwarded-for` игнорируется; 20 неудач для 20 разных email с одного доверенного IP при ротации `x-forwarded-for` → `429` (обход IP-лимита невозможен), в БД только `ip = 203.0.113.60`; другой доверенный IP не заблокирован;
- без доверенного заголовка (main server с настроенным `x-real-ip`, запросы без него) `x-forwarded-for` не становится IP (`ip = NULL`), а 6-я попытка с верным паролем → `429` по email-лимиту даже при меняющемся `x-forwarded-for`;
- отдельный production-сервер без `AUTH_TRUSTED_PROXY_IP_HEADER`: заголовки `x-forwarded-for`/`x-real-ip`/`cf-connecting-ip` игнорируются, в БД `ip = NULL`;
- в логах сервера нет IP-адресов и email.

ADR-0034 обновлён под фактическое поведение, статус оставлен `proposed`.

### 1.4. Тесты (реальный PostgreSQL 18.7) — 82/82

- **`packages/db/tests` — 57/57** (обновлены под 60 таблиц/12 миграций; проверяют откат/повторное применение `0011`, атомарность rollback, целостность).
- **`packages/core/tests/auth.test.ts` — 11/11**: конкурентный bootstrap (два параллельных вызова → ровно один владелец, второй `OwnerAlreadyExistsError`); повторный bootstrap отклоняется; Argon2id PHC-формат/соль/verify; вход с верным паролем (сессия в БД с SHA-256 токена ≠ токену, `last_login_at`, событие без секретов); неверный пароль и несуществующий email → одинаковый `invalid_credentials`, без сессии, с записью попыток; rate limit по email (5 неудач → `rate_limited`, восстановление после сдвига окна); rate limit по IP (20 неудач) + очистка неудач после успешного входа; активная/истёкшая/отозванная сессия, удаление истёкшей, повторное использование отозванного токена; CSRF (подпись, подмена, срок, чужой секрет, слабый/отсутствующий `AUTH_SECRET`); гигиена логов (нет паролей/токенов/хешей/секретов, запрещённые ключи отбрасываются); CLI bootstrap (создание владельца, отказ второго запуска `OWNER_ALREADY_EXISTS`, отсутствие пароля в выводе).
- **`apps/web/tests/auth-http.test.ts` — 14/14** против production-сборки (`next build` + `next start` на свободном порту, реальные HTTP-запросы): без сессии `/` и приватная страница → редирект на `/login` (с `next`), `/api/auth/me` → `401`; `/login` публичен (200), без регистрации (`POST /api/auth/register` → 404, `/register` → редирект), невалидная cookie не вызывает цикл; вход с верным паролем → `200`, Set-Cookie содержит `HttpOnly`, `SameSite=Lax`, `Secure`, `Path=/`, доступ к `/` и `/api/auth/me`, `/login` с валидной сессией → редирект на `/`; неверный пароль и неизвестный email → `401 {error:"invalid"}` без cookie; CSRF (нет/неверный токен, чужой `Origin` → `403`; logout без CSRF → `403` и сессия остаётся валидной); истёкшая сессия → API `401`, страница → редирект; logout → `200`, `Max-Age=0`, старый токен → `401` и редирект, после нового входа старый токен по-прежнему недействителен; rate limit → 5 неудач и `429` + `Retry-After`; HTML-форма входа/выхода (303-редиректы); в логах сервера нет пароля, токенов, `$argon2id`, `AUTH_SECRET`, IP и email; Proxy защищает URL с точкой; доверенный IP берётся только из настроенного заголовка (игнорирование `x-forwarded-for`, невозможность обхода IP-лимита, `ip = NULL` без настройки).
- Соответствие обязательному списку проверок: правильный пароль ✓, неправильный пароль ✓, несуществующий email ✓, истёкшая сессия ✓, отозванная сессия ✓, повторное использование отозванного токена ✓, невозможность создать второго владельца ✓, отсутствие открытой регистрации ✓, доступ к приватным маршрутам без сессии ✓, доступ с действующей сессией ✓, logout ✓, CSRF ✓, защита от перебора ✓, отсутствие паролей и токенов в логах ✓.

## 2. Какие файлы созданы / изменены (PR #4)

| Файл | Действие | Назначение |
|---|---|---|
| `packages/shared/src/auth.ts`, `src/index.ts`, `tsconfig.json` | созданы/изменены | Константы аутентификации; `allowImportingTsExtensions` для `.ts`-импорта |
| `packages/core/package.json`, `tsconfig.json`, `vitest.config.ts` | изменены/созданы | Зависимости (`@node-rs/argon2` 2.2.2, `@stalcraft/db`, `@stalcraft/shared`, `zod` 4.6.7), скрипты `test`, `bootstrap` |
| `packages/core/src/auth/{logging,validation,password,csrf,sessions,owner,login}.ts`, `src/index.ts`, `src/scripts/bootstrap-owner.ts` | созданы/изменены | Сервис аутентификации и CLI bootstrap |
| `packages/core/tests/{helpers,auth.test}.ts` | созданы | Интеграционные тесты аутентификации (PostgreSQL 18) |
| `packages/db/src/schema/auth.ts`, `src/schema/core.ts`, `src/schema/index.ts`, `package.json` | созданы/изменены | Drizzle-таблица `auth_login_attempts`, экспорт `citext` и `./migrations` |
| `packages/db/drizzle/0011_auth_rate_limits.sql`, `drizzle/down/0011_auth_rate_limits.down.sql`, `drizzle/meta/{_journal.json,0011_snapshot.json}` | созданы/изменены | Миграция rate limit + down + журнал/снимок |
| `packages/db/tests/{helpers,migrations.test}.ts`, `packages/db/README.md` | изменены | Обновлены счётчики (60 таблиц, 12 миграций), тесты отката `0011`, документация |
| `apps/web/proxy.ts`, `lib/auth.ts` | созданы | Защита маршрутов (Next.js 16 proxy, узкий matcher) и серверные auth-хелперы (доверенный IP только из `AUTH_TRUSTED_PROXY_IP_HEADER`) |
| `apps/web/app/api/auth/{login,logout,me}/route.ts` | созданы | API входа, выхода и текущей сессии |
| `apps/web/app/login/page.tsx`, `app/page.tsx`, `app/globals.css`, `next.config.ts`, `tsconfig.json` | созданы/изменены | Страница входа, защищённая главная, стили, `serverExternalPackages`, TS-настройки |
| `apps/web/package.json`, `vitest.config.ts`, `tests/auth-http.test.ts` | изменены/созданы | Зависимости (`@stalcraft/core`, `@stalcraft/db`, `zod`, `vitest`), HTTP-тесты |
| `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` | изменены | Скрипты `auth:bootstrap`, `test:core`, `test:web`, `test`; lockfile |
| `.env.example` | изменён | `AUTH_SECRET` (плейсхолдер) и комментарий про bootstrap |
| `README.md`, `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`, `docs/ROADMAP.md`, `docs/TASKS.md`, `docs/DECISIONS.md` (ADR-0034), `docs/DATA_MODEL.md` (`auth_login_attempts`) | изменены | Синхронизация статусов, анализ безопасности, документация |

## 3. Какие решения приняты

- **ADR-0034 (`proposed`)** — все решения по аутентификации зафиксированы явно (см. §1.1); после ревью/утверждения владельцем статус меняется на `accepted`.
- **Bootstrap только через CLI** — отсутствие HTTP-endpoint исключает удалённое создание владельца; advisory-lock + `count(*) = 0` защищает от гонок; повторный запуск отклоняется.
- **Argon2id `@node-rs/argon2` 2.2.2** — выбран из-за готовых нативных пребилдов под Windows/Node 26 (модуль `argon2` требует сборки); параметры OWASP-минимума.
- **Хеширование токена сессии SHA-256** — соответствует `sessions.token_hash` из `DATA_MODEL.md`; сам токен существует только в cookie клиента.
- **CSRF без новой таблицы** — stateless HMAC-токен с обязательным `AUTH_SECRET`; при отсутствии секрета приложение fail closed (секрет не имеет значения по умолчанию).
- **Rate limit в PostgreSQL** — новая операционная таблица `auth_login_attempts` (миграция `0011`), игровая модель не менялась; транзакция с advisory-lock по email/IP.
- **Next.js 16 `proxy.ts`** — используется новое имя файла (middleware переименован в proxy и всегда работает в Node.js runtime); proxy только оптимистичная проверка cookie, безопасность обеспечивается проверкой сессии по БД в DAL/route handlers; публичный `/login` и обработчики `/api/auth/*` исключают циклы редиректов; matcher исключает только конкретные системные/статические пути.
- **Доверенный IP** — только из одного заголовка, явно заданного `AUTH_TRUSTED_PROXY_IP_HEADER` (`x-real-ip`/`cf-connecting-ip`), который очищает/перезаписывает доверенный ingress; `x-forwarded-for` не доверяется; без настройки IP = `null` (email-лимит сохраняется).
- **`serverExternalPackages: ["@node-rs/argon2", "pg"]`** — чтобы Next не бандлил нативный модуль и `pg`.
- **Загрузка корневого `.env` в `apps/web/lib/auth.ts`** — Next ищет `.env` только в `apps/web`; для локальной разработки корневой `.env` подгружается через `process.loadEnvFile` (существующие переменные окружения не переопределяются).
- **Zod добавлен в `apps/web`** для обработки `ZodError` в route handler; в `packages/shared` добавлен `allowImportingTsExtensions` для импорта `.ts`-констант.
- **Тесты:** ядро — интеграционные на реальном PostgreSQL 18.7; web — HTTP-тесты против production-сборки Next.js; БД-тесты обновлены под миграцию `0011`.

## 4. Проверки: что реально выполнено

Окружение: Node.js **v26.15.0** (портативная сборка), pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, React **19.3.1**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`, БД `stalcraft_test`), `@node-rs/argon2` **2.2.2**, `zod` **4.6.7**, Drizzle ORM **0.45.4**, Drizzle Kit **0.31.11**, драйвер `pg` **8.23.1**, `@types/pg` 8.23.1, `tsx` 4.23.16, Vitest 5.1.2.

| Команда | Результат |
|---|---|
| `pnpm install --frozen-lockfile` | ✅ lockfile актуален |
| `pnpm typecheck` | ✅ exit 0, все пакеты (`@stalcraft/shared`, `@stalcraft/core`, `@stalcraft/db`, `@stalcraft/web`, worker и др.) |
| `pnpm build` | ✅ «Compiled successfully»; маршруты `ƒ /`, `ƒ /login`, `ƒ /api/auth/login`, `ƒ /api/auth/logout`, `ƒ /api/auth/me`, `ƒ Proxy (Middleware)` |
| `pnpm db:check` | ✅ «Everything's fine» |
| `pnpm --filter @stalcraft/db generate` | ✅ «No schema changes, nothing to migrate» |
| `pnpm test:db` | ✅ 2 файла, **57/57** тестов |
| `pnpm test:core` | ✅ 1 файл, **11/11** тестов |
| `pnpm test:web` | ✅ 1 файл, **14/14** тестов (production Next server) |
| `pnpm test` | ✅ **82/82** теста (db → core → web последовательно) |
| `main` не изменялся напрямую | ✅ head `main` = `2f0d9c5aa427c4834a75d703a377cfe2d923012d` (merge PR #3); изменения T-103 — только в ветке `feat/step-1-owner-auth` |

### Запланировано (не выполнено)

- T-104 (`/api/health`, базовый layout, страница-заглушка), T-105 (CI GitHub Actions, включая PostgreSQL 18, migrate-check, тесты аутентификации), T-106 (Docker Compose), T-107 (базовые unit/integration/smoke E2E), T-108 (линтер/форматтер, pg-boss + `job_runs`).
- T-307/T-608 (будущие CHECK), отложенные таблицы (`media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`), бэкапы/restore (T-802).

## 5. Что осталось / открытые вопросы

1. PR #4 ожидает ревью ChatGPT; merge выполняет владелец.
2. Утвердить ADR-0034 (или скорректировать параметры: TTL сессии 7 суток, CSRF 12 ч, лимиты 5/20 за 15 мин, `AUTH_SECRET` обязателен, `auth_login_attempts`).
3. `main` технически не защищена (`protected: false`, ADR-0029) — решение владельца (T-904).
4. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.
5. PostgreSQL 18 против 19; хостинг; верификация источников; привязка фракций к сторонам; политика скриншотов/карт; `min_level`, Passkey и многократные награды вне v1.

## 6. Что требует проверки ChatGPT (ревью PR #4)

1. **Границы объёма:** нет `/api/health` (T-104), CI (T-105), Docker Compose (T-106), pg-boss/`job_runs` (T-108), Passkey/WebAuthn, публичной регистрации, игровых данных; `main` не изменялся; PR #4 не смержен.
2. **Анализ и документация:** ADR-0034 (`proposed`) с перечнем пробелов и решениями; `DATA_MODEL.md` §2/§12 дополнены `auth_login_attempts`; `TASKS.md` (T-102 → `done` с merge commit `2f0d9c5…`, T-103 → `review`), `PROJECT_STATUS.md`, `ROADMAP.md`, `README.md`, `AI_HANDOFF.md`.
3. **Bootstrap:** отсутствие HTTP-endpoint и публичной регистрации; advisory-lock + `count(*) = 0`; отказ второго владельца (в т.ч. параллельно и через CLI); отсутствие хардкода/стандартного пароля/секретов в логах; подсказка на `/login` при отсутствии владельца.
4. **Пароли:** Argon2id (`m=19456,t=2,p=1`, output 32), PHC в `accounts.password_hash`, фиктивная проверка для несуществующего email, единый ответ `invalid_credentials`, политика длины.
5. **Сессии и cookie:** в БД только SHA-256 токена; `HttpOnly`, `Secure` в production, `SameSite=Lax`, `Path=/`, TTL 7 суток; проверка `expires_at`/`is_active`; удаление истёкших; logout-отзыв; повторное использование отозванного/истёкшего токена отклоняется.
6. **CSRF:** HMAC-подпись, TTL, `timingSafeEqual`, обязательный `AUTH_SECRET` (fail closed), проверка `Origin`/`Host`, CSRF проверяется до отзыва сессии в logout; ошибки → 403.
7. **Rate limit:** таблица `auth_login_attempts` (миграция `0011` + down), скользящее окно 15 минут, лимиты 5/email и 20/IP, `429` + `Retry-After`, транзакция с advisory-lock, очистка после успеха, retention 24 ч.
8. **Защита маршрутов:** `proxy.ts` (Next 16) — редирект страниц с `next`, `401` для API, публичные `/login`/`/api/auth/*`/`/api/health`; matcher исключает только `_next/static`, `_next/image`, `_next/webpack-hmr`, `favicon.ico`, `robots.txt`, `sitemap.xml` (страницы/API с точкой защищены); отсутствие циклов редиректов (невалидная cookie на `/login` → 200); серверная проверка сессии по БД на `/`, `/api/auth/me`, `/api/auth/logout`; `sanitizeNextPath` против open redirect.
8a. **Доверие к IP:** `getClientIp` доверяет только заголовку из `AUTH_TRUSTED_PROXY_IP_HEADER` (`x-real-ip`/`cf-connecting-ip`), валидирует IPv4/IPv6; `x-forwarded-for` игнорируется; без настройки `ip = NULL` и IP-лимит не применяется, email-лимит сохранён; IP не логируется; ADR-0034 соответствует поведению и остаётся `proposed`.
9. **Логи и ошибки:** нет паролей/токенов/хешей/cookie/`AUTH_SECRET`/email/IP в логах; generic-ошибки без деталей; `logAuthEvent` фильтрует запрещённые ключи.
10. **БД/тесты:** миграция `0011` корректна и обратима (down), `db:check`/`generate` без дрейфа, 60 таблиц/12 миграций; 82/82 теста на реальном PostgreSQL 18.7 (57 db + 11 core + 14 web HTTP); покрытие всех обязательных сценариев из задания.

## 7. Какой следующий шаг

1. ChatGPT проверяет PR #4; замечания (если есть) вносятся в ветку `feat/step-1-owner-auth`.
2. Владелец выполняет merge PR #4 в `main` и принимает решение по ADR-0034.
3. Следующая задача этапа 1 — **T-104**: `/api/health`, базовый layout, страница-заглушка. Затем T-105…T-108.
4. До merge PR #4 новые задачи не начинаются; `main` напрямую не изменяется.
