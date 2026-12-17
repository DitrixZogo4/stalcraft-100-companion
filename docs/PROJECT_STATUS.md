# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-17 (этап 1 — тестовая инфраструктура, T-107)
**Текущий этап:** 1 — каркас проекта, приватный доступ, CI и тесты
**Ветка:** `feat/step-1-testing-infrastructure` (от `main` `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`) → PR [#8](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/8) в `main` (открыт, ожидает ревью ChatGPT; не смержен)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 — `accepted`; PR #1 объединён (`b31fd4c156`), PR #2 объединён (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), PR #3 объединён (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`), PR #4 объединён (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`), PR #5 объединён (`781a6d0f7e81f15d9578c38368efa53923dc3d6f`), PR #6 объединён (`d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`), PR #7 объединён (`63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`). ADR-0034 остаётся `proposed` до отдельного решения владельца.

## Сводка

| Направление | Статус | Комментарий |
|---|---|---|
| Проектная документация | ✅ Готово (ревизия 4 утверждена) | README + 10 документов в `docs/`; этап 0 завершён; ADR-0034 предложен |
| Архитектура | ✅ Утверждена (ревизия 4) | Модульный монолит Next.js 16 + PostgreSQL 18 + воркер на pg-boss |
| Модель данных | ✅ Утверждена (ревизия 4) + дополнение T-103 | 60 таблиц: 59 из T-102 + операционная `auth_login_attempts` (ADR-0034) |
| Каркас монорепозитория (T-101) | ✅ Готово (PR #2 объединён) | `apps/web`, `apps/worker`, `packages/*`, pnpm workspace + lockfile, строгий TS |
| Совместимость тулинга (T-109) | ✅ Подтверждена фактически (PR #2 объединён) | Node 26.15.0, pnpm 12.29.0, Next.js 16.5.2, React 19.3.1, TypeScript 6.0.3 |
| PostgreSQL 18 + Drizzle + схема БД (T-102) | ✅ Готово (PR #3 объединён) | 59 таблиц + 11 миграций, seed, интеграционные тесты БД; атомарность rollback исправлена |
| Приватная аутентификация владельца (T-103) | ✅ Готово (PR #4 объединён) | Argon2id, серверные сессии, cookie, CSRF, rate limit в PostgreSQL, `/login`, `proxy.ts`, CLI bootstrap, миграция `0011` |
| `/api/health`, базовый layout, заглушка (T-104) | ✅ Готово (PR #5 объединён) | Публичный `GET /api/health` (`checkDatabaseHealth()`), 200/503, `Cache-Control: no-store`, без утечек; layout; защищённая главная |
| CI GitHub Actions (T-105) | ✅ Готово (PR #6 объединён) | `.github/workflows/ci.yml`; jobs обновлены в T-107 (`typecheck-build`, `unit`, `migrate-check`, `integration`, `e2e`, `docker-smoke`) |
| Docker Compose (T-106) | ✅ Готово (PR #7 объединён) | `compose.yaml` (`migrate`, `web`, `worker`, `postgres:18`, `minio`), Dockerfile'ы, порты на `127.0.0.1`, MinIO из исходников; CI job `docker-smoke` успешно прошёл в GitHub Actions (run 49904310839, attempt 2) |
| Тестовая инфраструктура (T-107) | 🟡 Выполнено, на ревью | Разделение `test:unit` (34, без БД) / `test:integration` (87, PostgreSQL 18) / `test:e2e` (Playwright 1.66.0, 6 тестов — 8 сценариев) / `test`; в CI jobs `unit`, `integration`, `e2e`; `test:db`/`test:core`/`test:web` сохранены |
| Код игровых модулей | ⛔ Не начат | Только каркас и заглушки; игровых данных нет |
| pg-boss, линтер | ⛔ Не начаты | Задача T-108 — следующая в этапе 1 |
| GitHub-инфраструктура | ✅ Настроена | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager |
| Техническая защита `main` | ⚠️ Отсутствует | API: `protected: false`; действует организационный контроль (ADR-0029) |

## Этап 0 — завершён

- Ревизия 4 архитектуры согласована ChatGPT и утверждена владельцем; PR #1 объединён в `main` (merge commit `b31fd4c156`).
- ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.

## Этап 1: объединённые PR

- **PR #2** (`feat/step-1-monorepo-skeleton`, merge commit `afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`) — T-101, T-109.
- **PR #3** (`feat/step-1-postgres-drizzle`, merge commit `2f0d9c5aa427c4834a75d703a377cfe2d923012d`) — T-102; атомарность rollback исправлена (`cc564d9`).
- **PR #4** (`feat/step-1-owner-auth`, merge commit `9a073b53f4aa9671b19452ca2f8d033eb865a9dc`) — T-103; замечания ревью исправлены (`2faf8e8`).
- **PR #5** (`feat/step-1-health-layout`, merge commit `781a6d0f7e81f15d9578c38368efa53923dc3d6f`) — T-104; таймаут health-check исправлен (`32a00be`).
- **PR #6** (`feat/step-1-github-actions-ci`, merge commit `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`) — T-105: CI GitHub Actions.
- **PR #7** (`feat/step-1-docker-compose`, merge commit `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`) — T-106: Docker Compose (`migrate`, `web`, `worker`, `postgres:18`, `minio`), Dockerfile'ы, порты на `127.0.0.1`, MinIO из официального архива исходников, job `docker-smoke`. Итоговый прогон CI перед merge успешен (attempt 2 run 49904310839: все 4 jobs — success; `docker-smoke` подтвердил миграции 12/12, `/login` 200, worker startup, S3 и сохранность данных после рестарта).

## Что сделано в T-107 (ветка `feat/step-1-testing-infrastructure`)

### 1. Разделение тестовых наборов

- **`pnpm test:unit`** — быстрые unit-тесты без PostgreSQL: `packages/core/tests/unit` (24 теста) и `apps/web/tests/unit` (10 тестов). Тесты не открывают соединений с БД; в CI job `unit` переменные `DATABASE_URL`/`TEST_DATABASE_URL` явно сбрасываются.
- **`pnpm test:integration`** — реальная PostgreSQL 18: `test:db` (57) → `packages/core/tests/integration` (12) → `apps/web/tests/integration` (18 HTTP-тестов на production-сборке Next.js). Всего 87 тестов.
- **`pnpm test:e2e`** — Playwright 1.66.0 + Chromium: `apps/web/e2e/auth.spec.ts` — 6 тестов, покрывающих 8 требуемых сценариев.
- **`pnpm test`** — полный набор: `test:unit` → `test:integration` → `test:e2e`.
- **Совместимость:** `pnpm test:db`, `pnpm test:core` (unit + integration `@stalcraft/core`), `pnpm test:web` (unit + integration `@stalcraft/web`) сохранены.

### 2. Unit-тесты (новые файлы)

- `packages/core/tests/unit/password.test.ts` (4): Argon2id-хеши с солью и параметрами (19 456 КиБ, t=2, p=1, 32 байта), проверка верного/неверного пароля (включая unicode), fail-closed для повреждённых/неподдерживаемых хешей, dummy-проверка.
- `packages/core/tests/unit/csrf.test.ts` (5): подпись/проверка HMAC-токена, граница срока действия, TTL по умолчанию, уникальные nonce, чужая подпись/подмена частей/истёкший токен, некорректные/пустые/слишком длинные токены, `getAuthSecret` (отсутствие, пробелы, 31/32 байта, многобайтовый UTF-8).
- `packages/core/tests/unit/validation.test.ts` (9): `emailSchema` (trim/lowercase, невалидные адреса, нестроковые значения), `passwordSchema` (границы 12/1024), `bootstrapOwnerInputSchema` (нормализация, необязательный/пустой/длинный `displayName`), `loginInputSchema`.
- `packages/core/tests/unit/logging.test.ts` (4): JSON-события, принудительное удаление запрещённых ключей (password/token/hash/secret/cookie/authorization), обрезка строк до 120 символов, отсутствие полей.
- `packages/core/tests/unit/sessions.test.ts` (2): генерация 256-битных base64url-токенов (уникальность), детерминированный SHA-256-хеш без раскрытия токена.
- `apps/web/tests/unit/auth-helpers.test.ts` (10): `sanitizeNextPath`, `isSameOrigin`, `getTrustedProxyIpHeader` (только `x-real-ip`/`cf-connecting-ip`, `x-forwarded-for` игнорируется), `getClientIp` (IPv4/IPv6, отклонение списков/портов/мусора, отсутствие доверенного заголовка), `getUserAgent`, cookie options.

### 3. Integration-тесты (PostgreSQL 18)

- Существующие 57 DB-тестов (`packages/db/tests`) сохранены без ослабления; перенесены только пути core/web тестов.
- `packages/core/tests/integration/auth.test.ts` (11): прежние интеграционные проверки (bootstrap владельца и конкурентность, CLI bootstrap, вход/rate limit по email и IP, сессии, логирование без секретов) + новые полезные сценарии: `revokeSessionById`, деактивация аккаунта (сессия недействительна, вход отклоняется, новая сессия не создаётся), `hasOwnerAccount`.
- `packages/core/tests/integration/test-database-guard.test.ts` (1): `TEST_DATABASE_URL` обязателен, БД с именем не на `_test` отклоняется (защита от очистки/миграций рабочей БД).
- `apps/web/tests/integration/auth-http.test.ts` (18): прежние HTTP-проверки без изменений логики (защита маршрутов, `/login`, вход/выход, CSRF, rate limit, доверенный IP, health 200/503/таймаут, layout, логи без секретов).
- Изоляция: каждый интеграционный набор в `beforeAll` пересоздаёт схему в `*_test`-БД; тесты очищают `auth_login_attempts`; `packages/core/tests/helpers.ts` получил опциональный параметр `env` для проверяемости guard'а.

### 4. E2E Playwright

- Зависимость: `@playwright/test@1.66.0` (точно, в `apps/web/devDependencies`), другие зависимости не обновлялись; браузер Chromium (headless shell) устанавливается `playwright install chromium` (в CI — `--with-deps chromium`).
- `apps/web/e2e/prepare-database.ts`: проверяет суффикс `_test`, очищает схему, применяет 12 миграций, сверяет число применённых миграций с журналом, создаёт одноразового тестового владельца (`e2e-owner@example.invalid`, пароль-заглушка только для тестов); печатает JSON без секретов.
- `apps/web/playwright.config.ts`: `workers: 1`, `fullyParallel: false`, Chromium, production-сервер `next start` на `http://localhost:3107` (ожидание по `/api/health`), `DATABASE_URL` = тестовая БД, фиксированный тестовый `AUTH_SECRET`; `retries: 1` в CI; при падении сохраняются trace/screenshot, в CI загружается `playwright-report`.
- `apps/web/e2e/auth.spec.ts` — 8 сценариев (6 тестов): (1) неавторизованный редирект с `/` на `/login`; (2) поля `/login` (email/password, submit, скрытый CSRF, нет регистрации); (3) неверные учётные данные → `/login?error=invalid`, alert, нет cookie сессии, `/api/auth/me` 401, `/` недоступна; (4–5) успешный вход → `/`, данные владельца, HttpOnly/SameSite=Lax cookie, `/api/auth/me` 200, перезагрузка сохраняет сессию, `/login` с сессией → `/`; (6–7) выход → `/login`, cookie удалена, `/api/auth/me` 401, `/` снова редиректит на `/login`; (8) публичный `/api/health` → 200 `{"status":"ok"}` с `Cache-Control: no-store`.
- **Обнаруженное расхождение (зафиксировано, не «подгонялось»):** Next.js в route handler строит абсолютный редирект формы на `http://localhost:<port>`, даже если сервер слушает `127.0.0.1`. При открытии страницы по `127.0.0.1` host-only cookie теряется при переходе на `localhost` (в реальном браузере вход «зацикливался» бы на `/login`). E2E использует `http://localhost:3107` (как и обычный пользователь Docker Compose на `http://localhost:3000`), поэтому сценарий входа проходит корректно. Само поведение приложения в этой задаче не изменялось; при необходимости отдельного решения (относительные `Location` в редиректах или учёт заголовка `Host`) — отдельная задача.

### 5. CI GitHub Actions

`.github/workflows/ci.yml` (permissions `contents: read`, без секретов, прежние триггеры/concurrency):
- `typecheck-build` — без изменений;
- **`unit`** (новый, 10 мин) — `pnpm install --frozen-lockfile`, `unset DATABASE_URL TEST_DATABASE_URL`, `pnpm test:unit`;
- `migrate-check` — без изменений;
- **`integration`** (бывший `tests`, PostgreSQL 18, 30 мин) — `pnpm test:integration` (db + core integration + web HTTP);
- **`e2e`** (новый, PostgreSQL 18 с БД `stalcraft_e2e_test`, 30 мин) — готовность и версия PG, `playwright install --with-deps chromium`, `pnpm build`, `pnpm test:e2e`, при падении — artifact `playwright-report`;
- `docker-smoke` — без изменений.

## Фактически выполненные проверки T-107

Окружение: Windows, Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), Playwright **1.66.0** + Chromium headless shell 160, Docker отсутствует.

| Проверка | Команда | Результат |
|---|---|---|
| Установка зависимостей | `pnpm install --frozen-lockfile` | ✅ lockfile актуален (добавлен только `@playwright/test@1.66.0`) |
| Typecheck | `pnpm typecheck` | ✅ все пакеты, включая `e2e/` и `playwright.config.ts` |
| Unit без БД | `env -u DATABASE_URL -u TEST_DATABASE_URL pnpm test:unit` | ✅ **34/34** (24 core + 10 web) |
| Integration | `pnpm test:integration` | ✅ **87/87** (57 db + 12 core + 18 web) на PostgreSQL 18.7 |
| E2E | `pnpm test:e2e` | ✅ **6/6** тестов (8 сценариев), Chromium |
| Полный набор | `pnpm test` | ⚠️ unit **34/34** и integration **87/87** прошли; E2E в объединённом локальном прогоне упёрся в sandbox-хук удаления временных trace-файлов (не ошибка тестов). Отдельные `pnpm test:e2e` и `playwright test --trace off` — **6/6**; в CI все jobs, включая `e2e`, успешны |
| Повторный запуск | повторные прогоны E2E и integration на той же БД | ✅ подготовка БД каждый раз пересоздаёт схему; результаты не зависят от остатков |
| `db:check` / drift | `pnpm db:check`, `pnpm --filter @stalcraft/db generate` | ✅ миграции не менялись, дрейфа нет |
| YAML / workflow | `npx yaml-lint`, `actionlint 1.7.12` | ✅ без замечаний |
| `main` не изменялся | GitHub API | ✅ head `main` = `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2` (merge PR #7) |
| GitHub Actions (PR #8) | run [49917346522](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/49917346522) | ✅ все 6 jobs успешны с первого запуска: `Typecheck and build`, `Unit tests (no database)` (24 + 10), `Integration tests (PostgreSQL 18)` (57 + 12 + 18), `E2E tests (Playwright + PostgreSQL 18)` (6 passed; Chromium с `--with-deps`, БД `stalcraft_e2e_test`, 12 миграций), `Migrations check (PostgreSQL 18)`, `Docker Compose smoke test` |

### Ограничения и что не проверено локально

- **Playwright локально ставился только Chromium под Windows;** установка с `--with-deps` и запуск Chromium в Linux подтверждены в CI job `e2e` (run 49917346522, 6 passed).
- **Нет Docker-демона** — `docker-smoke` в этой задаче не менялся; его успешность подтверждена ранее в GitHub Actions (run 49904310839, attempt 2).
- **E2E покрывает только существующий функционал** (вход/выход/защита маршрутов/health); игровых модулей, карты, гайдов, заданий, диалогов, чек-листов и наград ещё нет — E2E-сценарии для них появятся вместе с реализацией.
- **Поведение редиректов Next.js на `localhost`** зафиксировано выше; E2E использует `localhost`, как и реальный пользователь.

## Запланированные (ещё не выполненные) задачи

- Этап 1: **T-108** — ESLint/Prettier + конвенции коммитов (lint-job в CI), pg-boss и `job_runs` (после чего worker начнёт использовать PostgreSQL и Dockerfile worker потребует установки зависимостей).
- Таблицы, отложенные до соответствующих этапов: `media_assets`, `marker_media`, `monitor_jobs`, `job_runs`, `review_items`, `audit_log`, `backup_runs`, `export_jobs`.
- Будущие проверки БД T-307/T-608; бэкапы/restore (T-802).

## Открытые вопросы (требуют решения владельца)

1. Утвердить ADR-0034 (параметры Argon2id, TTL сессии 7 суток, CSRF TTL 12 ч, лимиты 5/20 за 15 минут, обязательный `AUTH_SECRET`, таблица `auth_login_attempts`).
2. Подтвердить состав фракций и их привязку к сторонам по проверенным источникам.
3. Определить хостинг приложения.
4. Утвердить политику использования скриншотов и источников карт.
5. Утвердить приоритет наполнения контентом после этапа 2.
6. Подтвердить выбор PostgreSQL 18 против PostgreSQL 19.
7. Решить вопрос технической защиты `main` (ADR-0029, T-904).
8. Отдельным решением утвердить или отклонить оставшиеся `proposed` ADR: ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012.
9. Утвердить подход к MinIO (сборка из официального архива исходников закреплённого релиза).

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
| Утечка внутренних данных через health-check | Низкое | Публичный `GET /api/health` возвращает только `{status:"ok"|"error"}` и `Cache-Control: no-store`, без деталей; в логах нейтральное событие |
| Зависшие запросы/соединения при health-check | Низкое | Выделенный `pg.Client` с pg-native таймаутами и принудительным `end()` по дедлайну; общий пул не затрагивается |
| Утечка секретов через CI/Docker/тесты | Низкое | В репозитории нет секретов; в тестах и Compose — только заглушки; `.env` в `.gitignore`/`.dockerignore`; `permissions: contents: read` |
| Нестабильность E2E в CI | Среднее | `workers: 1`, последовательные тесты, `retries: 1`, ожидание готовности по `/api/health`, подготовка чистой БД перед каждым запуском, artifact с отчётом при падении |
| Локальные учётные данные Compose | Низкое | В README/`.env.example` явно указано, что значения — только для локальной разработки и не для production |
| MinIO: официальные образы/бинарники удалены | Среднее | Сборка из официального архива исходников с закреплением commit и SHA-256; при необходимости замены — отдельное решение/ADR |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |

## Следующий шаг

ChatGPT проверяет PR T-107 (`feat/step-1-testing-infrastructure` → `main`): разделение unit/integration/E2E, новые unit- и integration-тесты, Playwright E2E, jobs `unit`/`integration`/`e2e` в CI, документация. После ревью и merge — **T-108**: ESLint/Prettier + конвенции коммитов, pg-boss и `job_runs`.
