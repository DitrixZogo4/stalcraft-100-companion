# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-17 (этап 1 — тестовая инфраструктура, T-107)
**Этап:** 1 — каркас проекта, приватный доступ, CI и тесты (T-101, T-109, T-102, T-103, T-104, T-105, T-106 объединены в `main`; T-107 — на ревью; T-108 впереди)
**Ветка:** `feat/step-1-testing-infrastructure` (от `main` `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`)
**Pull Request:** [#8](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/8) — `feat/step-1-testing-infrastructure` → `main` (открыт, ожидает ревью ChatGPT; не смержен)

## 1. Состояние `main`

- `main` = `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2` (merge PR #7, T-106 Docker Compose). `main` напрямую не изменялся.
- Объединённые PR этапа 1: #2 (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`, T-101/T-109), #3 (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`, T-102), #4 (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`, T-103), #5 (`781a6d0f7e81f15d9578c38368efa53923dc3d6f`, T-104), #6 (`d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`, T-105), #7 (`63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`, T-106).
- T-106 закрыта: `docker-smoke` в CI успешно прошёл (run 49904310839, attempt 2: `Typecheck and build`, `Migrations check`, `Tests`, `Docker Compose smoke test` — success; `migrate` 12/12, `/login` 200, worker startup, S3, сохранность данных после рестарта).

## 2. Что сделано в T-107

### 2.1. Разделение тестовых наборов

| Команда | Состав | PostgreSQL |
|---|---|---|
| `pnpm test:unit` | `packages/core/tests/unit` (24 теста) + `apps/web/tests/unit` (10 тестов) | не требуется (unit-job сбрасывает `DATABASE_URL`/`TEST_DATABASE_URL`) |
| `pnpm test:integration` | `pnpm test:db` (57) + `packages/core/tests/integration` (12) + `apps/web/tests/integration` (18) | PostgreSQL 18 (`TEST_DATABASE_URL`, `*_test`) |
| `pnpm test:e2e` | Playwright 1.66.0 + Chromium, `apps/web/e2e` (6 тестов / 8 сценариев) | PostgreSQL 18 (`TEST_DATABASE_URL` или `DATABASE_URL`, `*_test`) |
| `pnpm test` | `test:unit` → `test:integration` → `test:e2e` | да |
| `pnpm test:db` / `pnpm test:core` / `pnpm test:web` | сохранены: db — 57; core — unit + integration; web — unit + integration | да (кроме unit-части) |

Скрипты: корневой `package.json` (`test:unit`, `test:integration`, `test:e2e`, `test`), `packages/core/package.json` (`test:unit`, `test:integration`, `test`), `packages/db/package.json` (`test:integration`, `test`), `apps/web/package.json` (`test:unit`, `test:integration`, `test:e2e`, `test`).

### 2.2. Unit-тесты (без PostgreSQL)

- `packages/core/tests/unit/password.test.ts` (4): Argon2id-хеши с солью и параметрами 19 456 КиБ / t=2 / p=1 / 32 байта; верный/неверный пароль (включая unicode); повреждённые/неподдерживаемые хеши → `false` без исключения; dummy-проверка.
- `packages/core/tests/unit/csrf.test.ts` (5): создание/проверка HMAC-токена, граница истечения срока, TTL по умолчанию, уникальные nonce, чужая подпись/подмена/расширение срока, некорректные/пустые/слишком длинные токены, `getAuthSecret` (нет значения, пробелы, 31/32 байта, многобайтовый UTF-8).
- `packages/core/tests/unit/validation.test.ts` (9): `emailSchema`, `passwordSchema` (границы 12/1024), `bootstrapOwnerInputSchema` (нормализация, `displayName` необязателен/пустой/>100), `loginInputSchema`.
- `packages/core/tests/unit/logging.test.ts` (4): JSON-строки, удаление запрещённых ключей (password/token/hash/secret/cookie/authorization), обрезка до 120 символов, вызов без полей.
- `packages/core/tests/unit/sessions.test.ts` (2): 256-битные base64url-токены (уникальность), детерминированный SHA-256-хеш.
- `apps/web/tests/unit/auth-helpers.test.ts` (10): `sanitizeNextPath`, `isSameOrigin`, `getTrustedProxyIpHeader`, `getClientIp` (IPv4/IPv6, отклонение списков/портов/мусора, отсутствие доверенного заголовка), `getUserAgent`, cookie options.

### 2.3. Integration-тесты (PostgreSQL 18)

- `packages/core/tests/auth.test.ts` перенесён в `packages/core/tests/integration/auth.test.ts`; unit-части (Argon2id, CSRF, secret) вынесены в unit-файлы без потери проверок. Добавлены: `revokeSessionById`, деактивация аккаунта (сессия недействительна, вход отклоняется, новая сессия не создаётся), `hasOwnerAccount`.
- `packages/core/tests/integration/test-database-guard.test.ts` (1): обязательность `TEST_DATABASE_URL` и запрет БД без суффикса `_test`.
- `packages/core/tests/helpers.ts`: `getTestDatabaseUrl(env = process.env)` — опциональный `env` для проверяемости guard'а.
- `apps/web/tests/auth-http.test.ts` перенесён в `apps/web/tests/integration/auth-http.test.ts` (исправлен путь `webDir` на `../..`), логика 18 HTTP-тестов не менялась.
- `packages/db/tests` (57 тестов) не менялись.

### 2.4. E2E (Playwright 1.66.0)

- `apps/web/package.json`: devDependency `@playwright/test` ровно `1.66.0`; lockfile обновлён только этой зависимостью (и её транзитивными пакетами).
- `apps/web/e2e/constants.ts` — одноразовые тестовые константы (email `e2e-owner@example.invalid`, пароль-заглушка, фиксированный тестовый `AUTH_SECRET`, порт 3107); не реальные секреты.
- `apps/web/e2e/prepare-database.ts` — запускается `node e2e/prepare-database.ts` перед `playwright test`: проверяет суффикс `_test`, очищает схему, применяет 12 миграций, сверяет их число с журналом, создаёт тестового владельца через `bootstrapOwner`, печатает JSON без секретов.
- `apps/web/playwright.config.ts` — `testDir: ./e2e`, `workers: 1`, `fullyParallel: false`, Chromium (`Desktop Chrome`), `retries: 1` в CI, `webServer`: `next start -p 3107 -H 127.0.0.1` с `DATABASE_URL` тестовой БД и тестовым `AUTH_SECRET`, готовность по `/api/health`, `baseURL = http://localhost:3107`.
- `apps/web/e2e/auth.spec.ts` — 6 тестов / 8 сценариев: редирект с `/` на `/login`; поля `/login` (email, password, submit, скрытый CSRF, отсутствие регистрации); неверные учётные данные (alert «Неверный email или пароль.», нет cookie сессии, `/api/auth/me` 401, `/` недоступна); успешный вход (доступ к `/`, данные владельца, HttpOnly/SameSite=Lax cookie, `/api/auth/me` 200, reload сохраняет сессию, `/login` → `/`); выход (→ `/login`, cookie удалена, `/api/auth/me` 401, `/` снова редиректит на `/login`); публичный `/api/health` → 200 `{"status":"ok"}`, `Cache-Control: no-store`.
- **Расхождение, зафиксированное при разработке:** Next.js в route handler формирует абсолютный `Location: http://localhost:<port>/...` (даже при сервере на `127.0.0.1`), поэтому при открытии по `127.0.0.1` host-only cookie не отправляется на `localhost` и вход возвращает на `/login`. E2E работает через `http://localhost:3107` (как пользователь Compose на `http://localhost:3000`); поведение приложения не изменялось.

### 2.5. CI (`.github/workflows/ci.yml`)

- `typecheck-build` — без изменений.
- **`unit`** (новый, `timeout-minutes: 10`) — install, `unset DATABASE_URL TEST_DATABASE_URL`, `pnpm test:unit`.
- `migrate-check` — без изменений.
- **`integration`** (бывший `tests`, PostgreSQL 18, `timeout-minutes: 30`) — `pnpm test:integration` (db + core integration + web HTTP).
- **`e2e`** (новый, PostgreSQL 18, БД `stalcraft_e2e_test`, `timeout-minutes: 30`) — ожидание PG и проверка версии 18, `pnpm --filter @stalcraft/web exec playwright install --with-deps chromium`, `pnpm build`, `pnpm test:e2e`, при падении — `actions/upload-artifact@v4` (`playwright-report`, `test-results`).
- `docker-smoke` — без изменений.
- Валидность: `yaml-lint` и `actionlint 1.7.12` — без замечаний.

### 2.6. Документация

- `README.md`: статус (PR #7 объединён, T-107 на ревью), команды тестов, раздел «Тестирование (T-107)», обновлённая таблица CI и локальный эквивалент CI.
- `docs/TASKS.md`: T-106 → `done` (merge commit PR #7 `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2`), T-107 → `review`.
- `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`: актуализированы под T-107; убраны устаревшие утверждения об открытом PR #7.
- `.gitignore` / `.dockerignore`: добавлены `playwright-report/`, `test-results/`, `blob-report/`.

## 3. Какие файлы созданы / изменены

| Файл | Действие | Назначение |
|---|---|---|
| `package.json` | изменён | Скрипты `test:unit`, `test:integration`, `test:e2e`, `test` |
| `packages/core/package.json` | изменён | `test:unit`, `test:integration` |
| `packages/db/package.json` | изменён | `test:integration` |
| `apps/web/package.json` | изменён | `test:unit`, `test:integration`, `test:e2e`; devDependency `@playwright/test@1.66.0` |
| `pnpm-lock.yaml` | изменён | Только `@playwright/test@1.66.0` и его транзитивные зависимости |
| `packages/core/tests/unit/*.test.ts` | созданы (5 файлов) | Unit-тесты password/csrf/validation/logging/sessions |
| `packages/core/tests/integration/auth.test.ts` | перенесён из `tests/auth.test.ts` и расширен | Интеграционные тесты аутентификации на PostgreSQL 18 |
| `packages/core/tests/integration/test-database-guard.test.ts` | создан | Защита от запуска на БД не `*_test` |
| `packages/core/tests/helpers.ts` | изменён | Опциональный `env` в `getTestDatabaseUrl` |
| `apps/web/tests/unit/auth-helpers.test.ts` | создан | Unit-тесты helper'ов `lib/auth.ts` |
| `apps/web/tests/integration/auth-http.test.ts` | перенесён из `tests/auth-http.test.ts` | HTTP-интеграционные тесты (18) |
| `apps/web/e2e/constants.ts` | создан | Тестовые константы E2E |
| `apps/web/e2e/prepare-database.ts` | создан | Подготовка чистой тестовой БД и владельца для E2E |
| `apps/web/e2e/auth.spec.ts` | создан | 8 E2E-сценариев (6 тестов) |
| `apps/web/playwright.config.ts` | создан | Конфигурация Playwright (Chromium, `next start`, `localhost`) |
| `.github/workflows/ci.yml` | изменён | Jobs `unit`, `integration` (вместо `tests`), `e2e` |
| `.gitignore`, `.dockerignore` | изменены | Исключение артефактов Playwright |
| `README.md`, `docs/TASKS.md`, `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md` | изменены | Документация T-107 |

Схема БД, миграции, бизнес-логика приложения, Dockerfile'ы и `compose.yaml` не изменялись. `main` напрямую не изменялся.

## 4. Проверки: что реально выполнено

Окружение: Windows, Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), Playwright **1.66.0** + Chromium headless shell 160, **Docker отсутствует**.

| Проверка | Команда | Результат |
|---|---|---|
| Установка | `pnpm install --frozen-lockfile` | ✅ |
| Typecheck | `pnpm typecheck` | ✅ все пакеты (включая `e2e/`, `playwright.config.ts`) |
| Unit без БД | `env -u DATABASE_URL -u TEST_DATABASE_URL pnpm test:unit` | ✅ **34/34** (24 core + 10 web) |
| Integration | `pnpm test:integration` | ✅ **87/87** (57 db + 12 core + 18 web) на PostgreSQL 18.7 |
| E2E | `pnpm test:e2e` | ✅ **6/6** тестов (8 сценариев), Chromium |
| Полный набор | `pnpm test` | ⚠️ unit **34/34**, integration **87/87**; E2E в объединённом локальном прогоне упёрся в sandbox-хук удаления trace-файлов (не ошибка тестов). Отдельные `pnpm test:e2e` и `playwright test --trace off` — **6/6**; в CI все jobs успешны |
| Повторный запуск | повторные прогоны E2E/integration | ✅ подготовка БД пересоздаёт схему; результаты не зависят от остатков |
| `db:check` / drift | `pnpm db:check`, `pnpm --filter @stalcraft/db generate` | ✅ без изменений миграций |
| YAML / workflow | `npx yaml-lint .github/workflows/ci.yml compose.yaml`, `actionlint 1.7.12` | ✅ без замечаний |
| `main` | GitHub API | ✅ `63cd8c1cad94fd0f46ad7ff2ee668319105fdaa2` (merge PR #7) |
| GitHub Actions (PR #8) | run [49917346522](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/49917346522) | ✅ все 6 jobs успешны с первого запуска: `typecheck-build`, `unit` (24 + 10), `integration` (57 + 12 + 18), `e2e` (6 passed; Chromium установлен с `--with-deps`, БД `stalcraft_e2e_test`, 12 миграций), `migrate-check`, `docker-smoke` |

### Не проверено локально / ограничения

- Установка Playwright с `--with-deps` и запуск Chromium в Linux подтверждены в CI job `e2e` (run 49917346522, 6 passed).
- Docker-демона локально нет; job `docker-smoke` не менялся и ранее подтверждён в GitHub Actions.
- Игровых модулей ещё нет — E2E покрывает только существующий функционал (вход/выход/защита маршрутов/health).

## 5. Что требует проверки ChatGPT

1. **Границы объёма:** только тестовая инфраструктура, Playwright, CI jobs и документация; нет изменений схемы БД, миграций, бизнес-логики, Dockerfile'ов, `compose.yaml`; зависимости не обновлялись, добавлен только `@playwright/test@1.66.0`; `main` не изменялся.
2. **Разделение наборов:** `test:unit` реально не требует PostgreSQL (unit-job сбрасывает `DATABASE_URL`/`TEST_DATABASE_URL`); `test:integration` использует реальную PostgreSQL 18 и `*_test`-БД с guard'ом; `test:e2e` — Playwright; `test` объединяет все три; `test:db`/`test:core`/`test:web` сохранены.
3. **Unit-тесты:** Argon2id, CSRF (валидный/неверный/истёкший), Zod-валидация и граничные случаи, логирование, helper'ы web; нет фиктивных тестов.
4. **Integration:** 57 DB-тестов сохранены; core integration расширен полезными сценариями (revokeSessionById, деактивация аккаунта, hasOwnerAccount); изоляция тестовых данных.
5. **E2E:** 8 требуемых сценариев реализованы; одноразовые тестовые учётные данные создаются автоматически; нет реальных секретов; зафиксировано расхождение с `localhost` в редиректах Next.js (E2E использует `localhost`, как реальный пользователь).
6. **CI:** jobs `unit`, `integration` (заменил `tests` с сохранением всех наборов), `e2e`; прежние проверки (`typecheck-build`, `migrate-check`, `docker-smoke`) сохранены; таймауты, кэш pnpm, установка Chromium `--with-deps`, artifact отчёта при падении, отсутствие секретов.
7. **Документация:** README (команды и раздел тестирования), TASKS (T-106 `done` с merge commit `63cd8c1…`, T-107 `review`), PROJECT_STATUS, AI_HANDOFF; нет устаревших утверждений об открытом PR #7.

## 6. Какой следующий шаг

1. ChatGPT проверяет PR T-107; замечания вносятся в ветку `feat/step-1-testing-infrastructure`.
2. Владелец выполняет merge PR в `main`.
3. Следующая задача этапа 1 — **T-108**: ESLint/Prettier + конвенции коммитов (lint-job в CI), pg-boss и `job_runs` (после чего расширить worker-stage Dockerfile зависимостями и подключить worker к PostgreSQL).
