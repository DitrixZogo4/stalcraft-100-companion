# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-16 (этап 1 — Docker Compose, T-106)
**Текущий этап:** 1 — каркас проекта, приватный доступ и CI
**Ветка:** `feat/step-1-docker-compose` (от `main` `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`) → PR [#7](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/7) в `main` (открыт, ожидает ревью ChatGPT; не смержен)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 — `accepted`; PR #1 объединён (`b31fd4c156`), PR #2 объединён (`afd1cbdca3b5058816bb77cfb2cdfbe0ee38f050`), PR #3 объединён (`2f0d9c5aa427c4834a75d703a377cfe2d923012d`), PR #4 объединён (`9a073b53f4aa9671b19452ca2f8d033eb865a9dc`), PR #5 объединён (`781a6d0f7e81f15d9578c38368efa53923dc3d6f`), PR #6 объединён (`d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`). ADR-0034 остаётся `proposed` до отдельного решения владельца.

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
| Приватная аутентификация владельца (T-103) | ✅ Готово (PR #4 объединён) | Argon2id, серверные сессии, cookie, CSRF, rate limit в PostgreSQL, `/login`, `proxy.ts`, CLI bootstrap, миграция `0011` |
| `/api/health`, базовый layout, заглушка (T-104) | ✅ Готово (PR #5 объединён) | Публичный `GET /api/health` (`checkDatabaseHealth()`), 200/503, `Cache-Control: no-store`, без утечек; layout; защищённая главная |
| CI GitHub Actions (T-105) | ✅ Готово (PR #6 объединён) | `.github/workflows/ci.yml`: `typecheck-build`, `migrate-check` (PostgreSQL 18), `tests` (PostgreSQL 18, 57 db + 11 core + 18 web); lint — T-108, unit-only — T-107 |
| Docker Compose (T-106) | 🟡 Выполнено, на ревью (PR #7) | `compose.yaml`: `migrate` (одноразовое применение миграций), `web`, `worker`, `postgres:18` (volume `postgres_data`), `minio` (volume `minio_data`, сборка из официального архива исходников); healthchecks PG/MinIO/web, `depends_on` (`web` ждёт `migrate: service_completed_successfully` и `postgres: service_healthy`); **все опубликованные порты привязаны к `127.0.0.1`**; worker keep-alive; `next.config.ts` → `output: "standalone"`; в CI: `docker compose config` + job `docker-smoke` (сборка/запуск стека, проверка `migrate`/таблицы `accounts`/числа миграций и идемпотентности, healthchecks, web `/api/health` и `/login`, worker startup, реальный S3 API MinIO и запись PostgreSQL с проверкой сохранности после рестарта); Docker-демон в локальном окружении отсутствует |
| Код игровых модулей | ⛔ Не начат | Только каркас и заглушки; игровых данных нет |
| pg-boss, линтер | ⛔ Не начаты | Задачи T-107/T-108 — следующие в этапе 1 |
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
- **PR #6** (`feat/step-1-github-actions-ci`, merge commit `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`) — T-105: CI GitHub Actions (typecheck/build, migrate-check, тесты на PostgreSQL 18).

## Что сделано в T-106 (PR #7)

1. **`compose.yaml`** — локальный стек из четырёх сервисов (без Redis/RabbitMQ, без reverse proxy и production-инфраструктуры):
   - **`postgres`**: `postgres:18`, постоянный volume `postgres_data:/var/lib/postgresql` (в образе 18 PGDATA=`/var/lib/postgresql/18/docker`, volume образа — `/var/lib/postgresql`), healthcheck `pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"`, порт `${POSTGRES_PORT:-5432}:5432`.
   - **`minio`**: сборка `docker/minio/Dockerfile`, постоянный volume `minio_data:/data`, healthcheck `curl -fsS http://127.0.0.1:9000/minio/health/live`, порты `${MINIO_API_PORT:-9000}:9000` и `${MINIO_CONSOLE_PORT:-9001}:9001`; `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`.
   - **`web`**: сборка `Dockerfile` (target `web`), `DATABASE_URL` с хостом **`postgres`** (имя сервиса, не localhost), `AUTH_SECRET`, порт `${WEB_PORT:-3000}:3000`, `depends_on: postgres: condition: service_healthy`, healthcheck через `GET /api/health`.
   - **`migrate`**: одноразовый сервис (сборка `Dockerfile` target `migrate`), `DATABASE_URL` с хостом `postgres`, `restart: "no"`, `depends_on: postgres: condition: service_healthy`, выполняет `pnpm db:migrate` и завершается с кодом 0 при успехе; `web` зависит от него через `condition: service_completed_successfully` (миграции не выполняются внутри web и не запускаются параллельно).
   - **`worker`**: сборка `Dockerfile` (target `worker`), `DATABASE_URL` (пока не используется скелетом; подготовлен для pg-boss в T-108), `depends_on: postgres: condition: service_healthy`; зависимость от `migrate` не добавлена, т.к. скелет worker пока не обращается к БД.
   - Все параметры имеют локальные значения-заглушки; секретов в репозитории нет. Внутри сети сервисы обращаются друг к другу по именам сервисов (`postgres`, `minio`).
2. **`Dockerfile`** (root, multi-stage): `base` (`node:26.15.0-bookworm-slim`, pnpm 12.29.0, `CI=true`, `NEXT_TELEMETRY_DISABLED=1`) → `deps` (копирование только манифестов workspace + `pnpm install --frozen-lockfile`) → `migrate` (`COPY . .`, `CMD ["pnpm", "db:migrate"]`) → `build-web` (`COPY . .`, `pnpm --filter @stalcraft/web build`) → runtime `web` (Next.js standalone: `.next/standalone` + `.next/static`, `USER node`, `CMD node apps/web/server.js`, порт 3000) и runtime `worker` (копия `apps/worker/package.json` и `src`, `USER node`, `CMD node apps/worker/src/index.ts`; Node 26 исполняет `.ts` нативно).
3. **`apps/web/next.config.ts`**: добавлен `output: "standalone"` для минимального runtime-образа web; обычные `pnpm build`/`pnpm start`/тесты продолжают работать (проверено).
4. **`docker/minio/Dockerfile`**: официальные образы/бинарники MinIO больше не распространяются (Docker Hub `minio/minio` → 404, quay.io недоступен, dl.min.io → 410 Gone). Поэтому MinIO собирается из официального архива исходников закреплённого релиза `RELEASE.2025-10-15T17-29-55Z` (commit `9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a`) с проверкой SHA-256 (`45521908307306e925c98d629e1c17d78c8b72b6ee242b1bfb1409f7d8ee5841`): `golang:1.24.8-alpine` → `CGO_ENABLED=0 go build -tags kqueue -trimpath -ldflags "-s -w"` → `alpine:3.22` + `ca-certificates` + `curl`, `ENTRYPOINT ["minio"]`, `CMD ["server","/data","--console-address",":9001"]`.
5. **`.dockerignore`**: исключены `.git`, `.github`, `.workbuddy-ai`, `node_modules`, `.next`, `.env`/`.env.*`, `coverage`, `dist`, `out`, `*.tsbuildinfo`, `next-env.d.ts` — в т.ч. `.env` не попадает в контекст сборки и standalone-образ.
6. **`.env.example`**: добавлен раздел Docker Compose (`POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PORT`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `MINIO_API_PORT`, `MINIO_CONSOLE_PORT`, `WEB_PORT`) с явной пометкой, что это локальные заглушки не для production; существующий `AUTH_SECRET` используется и Compose. `.env` остаётся в `.gitignore`.
7. **`apps/worker/src/index.ts`**: минимальный keep-alive (`setInterval`) + graceful shutdown по SIGTERM/SIGINT, чтобы контейнер worker не завершался сразу после стартового лога (pg-boss и задания не добавлялись — это T-108).
8. **CI**: в job `typecheck-build` добавлен шаг `docker compose config --quiet` (без сборки образов).
9. **Документация:** `README.md` (раздел «Docker Compose»: запуск, остановка, логи, сброс volumes, порты, переменные, предупреждение о локальных учётных данных, MinIO, bootstrap владельца; обновлён раздел CI), `docs/TASKS.md` (T-105 → `done` с merge commit PR #6 `d8afdf4b…`, T-106 → `review`), `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`.

### Исправления по ревью PR #7

1. **Публикация портов только на localhost (`compose.yaml`):** все четыре опубликованных порта привязаны к `127.0.0.1`: `127.0.0.1:${POSTGRES_PORT:-5432}:5432`, `127.0.0.1:${MINIO_API_PORT:-9000}:9000`, `127.0.0.1:${MINIO_CONSOLE_PORT:-9001}:9001`, `127.0.0.1:${WEB_PORT:-3000}:3000`. Переменные портов и значения по умолчанию сохранены; внутренняя сеть Compose и взаимодействие сервисов (`postgres`, `minio`) не изменялись. Проверено `docker compose config` — у всех портов `host_ip: 127.0.0.1`.
2. **Новый job `docker-smoke` в `.github/workflows/ci.yml`** (`ubuntu-latest`, `timeout-minutes: 30`, CI-only локальные env-значения без реальных секретов):
   - `docker compose config --quiet`; `docker compose up --build -d`;
   - ожидание `healthy` для `postgres`, `minio`, `web` (по `docker inspect`, дедлайн 180 с);
   - `GET /api/health` → `200` и тело `{"status":"ok"}`; `GET /login` → `200`;
   - worker: контейнер запущен (`State.Running=true`) и в логах есть `"service":"stalcraft-worker"` и `"event":"startup"`;
   - PostgreSQL: создаётся таблица `ci_smoke_persistence` и запись `t106-smoke` = `postgres-persisted`, чтение проверяется до рестарта;
   - MinIO: через реальный S3 API (`curl --aws-sigv4 "aws:amz:us-east-1:s3"`) создаётся bucket `stalcraft-smoke`, загружается объект `smoke/persist.txt` (`minio-smoke-persisted`) и читается обратно;
   - `docker compose down` (без `-v`) → `docker compose up -d` → повторное ожидание `healthy` → проверка, что запись PostgreSQL и S3-объект сохранились, и `GET /api/health` снова `200`;
   - при ошибке выводятся `docker compose ps -a` и `docker compose logs --no-color --tail=300`; всегда выполняется `docker compose down -v --remove-orphans` и удаление временных файлов.
   - Существующие jobs (`typecheck-build`, `migrate-check`, `tests`) и проверки не изменялись/не ослаблялись.

### Исправление падения `docker-smoke`: автоматические миграции через сервис `migrate`

**Причина (подтверждена по GitHub Actions run 49890390154):** в `docker-smoke` контейнеры успешно собирались и запускались, PostgreSQL/MinIO/web становились healthy, `/api/health` возвращал 200, но `GET /login` возвращал 500, так как в свежей БД отсутствовала таблица `accounts` (`PostgreSQL error 42P01: relation "accounts" does not exist`) — миграции при первом запуске Compose не применялись.

**Исправлено:**
- в `Dockerfile` добавлен target **`migrate`** (`FROM deps AS migrate`, `COPY . .`, `CMD ["pnpm", "db:migrate"]`) — workspace-зависимости, исходники и миграции `packages/db/drizzle` присутствуют;
- в `compose.yaml` добавлен одноразовый сервис **`migrate`**: `restart: "no"`, `DATABASE_URL` с hostname `postgres`, `depends_on: postgres: condition: service_healthy`, выполняет `pnpm db:migrate` и завершается с кодом 0 только при успехе;
- **`web`** зависит от `migrate` через `condition: service_completed_successfully` (и от `postgres: service_healthy`); миграции не выполняются внутри web и не запускаются параллельно;
- **`worker`** оставлен с зависимостью только от `postgres: service_healthy`: скелет worker пока не обращается к БД/миграциям (pg-boss — T-108), лишняя зависимость не добавлялась;
- **`docker-smoke`** обновлён: после `docker compose up --build -d` ожидается успешное завершение `migrate` (exit 0), проверяются наличие таблицы `public.accounts` и равенство числа применённых миграций (`drizzle.__drizzle_migrations`) числу записей `_journal.json`; затем проверяются healthy PostgreSQL/MinIO/web, `/api/health` 200, `/login` 200, worker startup, PostgreSQL-запись и MinIO S3 PUT/GET; после `docker compose down` (без `-v`) и `docker compose up -d` снова ожидается успешный `migrate` и проверяется идемпотентность (число миграций не изменилось, `accounts` существует), затем сохранность записи PostgreSQL и S3-объекта; при ошибке выводятся логи, всегда выполняется `docker compose down -v --remove-orphans`;
- **README** обновлён: `docker compose up --build` автоматически подготавливает чистую БД, ручной `pnpm db:migrate` для Compose не требуется; повторный запуск на сохранённых volumes безопасен (Drizzle не применяет миграции повторно); описаны `migrate`, зависимости `web`/`worker` и логи `migrate`.

**Локальная проверка идемпотентности миграций (PostgreSQL 18.7):** на чистой БД `stalcraft_migrate_test` `pnpm db:migrate` выполнен дважды: оба раза `appliedMigrations: 12`; `drizzle.__drizzle_migrations` — 12 записей, 12 уникальных `created_at`, таблица `accounts` существует. `docker compose config` подтверждает сервис `migrate`, `depends_on: migrate: service_completed_successfully` у `web` и отсутствие лишней зависимости у `worker`.

## Фактически выполненные проверки T-106

Окружение: Windows, Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), Docker **отсутствует** (нет `docker` CLI, Docker Desktop и сервиса `com.docker.service`).

| Проверка | Команда / способ | Результат |
|---|---|---|
| Валидация `compose.yaml` | standalone `docker compose v5.8.1` (`docker-compose.exe -f compose.yaml config --quiet` и полный `config`) | ✅ exit 0; 4 сервиса, volumes, healthchecks, `depends_on`, интерполяция переменных и хосты `postgres` корректны |
| `compose config` с `.env.example` | `docker-compose.exe --env-file .env.example -f compose.yaml config --quiet` | ✅ exit 0 |
| Привязка портов к localhost | `docker compose config` (проверка `host_ip`) | ✅ у всех 4 портов (`postgres` 5432, `minio` 9000/9001, `web` 3000) `host_ip: 127.0.0.1`; переменные портов и defaults сохранены |
| YAML-валидация | `npx --yes yaml-lint compose.yaml .github/workflows/ci.yml` | ✅ «YAML Lint successful» |
| Линт workflow | `actionlint 1.7.12` по `.github/workflows/ci.yml` | ✅ exit 0, замечаний нет |
| Образы base (Docker Hub API) | `node:26.15.0-bookworm-slim`, `golang:1.24.8-alpine`, `alpine:3.22`, `postgres:18` | ✅ теги существуют; у `postgres:18` проверены `PGDATA=/var/lib/postgresql/18/docker` и `VOLUME /var/lib/postgresql` |
| Архив MinIO | `github.com/minio/minio/archive/9e49d5e7…tar.gz` | ✅ доступен (24 МБ), SHA-256 совпадает с закреплённым в Dockerfile |
| Typecheck | `pnpm typecheck` | ✅ exit 0, все пакеты |
| Production-сборка | `pnpm build` | ✅ «Compiled successfully»; маршруты `/`, `/login`, `/api/auth/{login,logout,me}`, `/api/health`; `Proxy`; создаётся `.next/standalone` |
| Standalone-сервер web (локально, без Docker) | `node apps/web/.next/standalone/apps/web/server.js` с env `PORT=3106`, `DATABASE_URL` на тестовую PostgreSQL 18.7, `AUTH_SECRET` | ✅ `GET /api/health` → `200`, `Cache-Control: no-store`, `{"status":"ok"}`; `GET /login` → `200` |
| Worker | `node apps/worker/src/index.ts` (spawn, ожидание 1.5 с) | ✅ процесс остаётся запущенным, печатает startup JSON |
| MinIO из исходников + S3 API (локально, без Docker) | Go 1.24.8, архив `9e49d5e7…`, `CGO_ENABLED=0 go build -tags kqueue -trimpath -ldflags "-s -w"`; запуск MinIO и `curl --aws-sigv4 "aws:amz:us-east-1:s3"` | ✅ сборка успешна; `/minio/health/live` OK; PUT bucket → 200; PUT object → 200; GET object → `minio-smoke-persisted` |
| Идемпотентность миграций (локально, PostgreSQL 18.7) | чистая БД `stalcraft_migrate_test`: `pnpm db:migrate` дважды; проверка `drizzle.__drizzle_migrations` и `public.accounts` | ✅ оба запуска `appliedMigrations: 12`; 12 записей / 12 уникальных `created_at`; `accounts` существует |
| Тесты web | `pnpm test:web` | ✅ **18/18** (production `next build` + `next start`) |
| Все тесты | `pnpm test` | ✅ **86/86** (57 db + 11 core + 18 web) на PostgreSQL 18.7 |
| `main` не изменялся напрямую | GitHub API `commits/main` | ✅ head `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872` (merge PR #6) |
| Новый job `docker-smoke` | `.github/workflows/ci.yml` + локальная проверка YAML/actionlint | ✅ job добавлен (yaml-lint, actionlint 1.7.12 — без замечаний); реальный запуск на GitHub Actions — после push ветки (см. примечание ниже) |

### Что не удалось выполнить в текущем окружении (честно)

- **Docker-демон отсутствует**, поэтому локально не выполнялись: `docker compose up --build`, реальная сборка образов `web`/`worker`/`minio`, проверка healthcheck PostgreSQL и MinIO в контейнерах, HTTP-запрос к web из контейнера, сохранение данных в volumes после `docker compose down`/повторного `up`. Для этого добавлен job `docker-smoke` в GitHub Actions (на `ubuntu-latest` с Docker), который выполняет эти проверки в CI. Локально проверены `docker compose config` (включая `host_ip: 127.0.0.1`), YAML/actionlint, теги образов, SHA-256 архива MinIO, standalone web, worker, typecheck/build/тесты. Вместо этого проверены: `docker compose config` (standalone Compose v5.8.1), существование тегов базовых образов, SHA-256 архива MinIO, локальный запуск standalone-сервера Next.js и worker, а также полный набор тестов/typecheck/build.
- Сборка MinIO из исходников проверена локально: Go 1.24.8 + закреплённый архив `9e49d5e7…` → `CGO_ENABLED=0 go build -tags kqueue -trimpath -ldflags "-s -w"` успешно собрал MinIO (~4 мин 47 с на Windows); на реальном MinIO проверены healthcheck `/minio/health/live` и S3-команды из CI (`curl --aws-sigv4 "aws:amz:us-east-1:s3"`: PUT bucket → 200, PUT object → 200, GET object → `minio-smoke-persisted`). Первая сборка образа MinIO в Docker ожидаемо занимает несколько минут (загрузка Go-модулей и компиляция).

## Запланированные (ещё не выполненные) задачи

- Этап 1: T-107 (базовые unit/integration/smoke E2E тесты; после него — unit-job в CI), T-108 (ESLint/Prettier + конвенции коммитов; lint-job в CI; pg-boss и `job_runs`, после чего worker начнёт использовать PostgreSQL и Dockerfile worker потребует установки зависимостей).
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
9. Утвердить подход к MinIO: сборка из официального архива исходников закреплённого релиза (официальные образы/бинарники MinIO удалены).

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
| Утечка секретов через CI/Docker | Низкое | В репозитории нет секретов; в Compose — локальные заглушки; `.env` в `.gitignore` и `.dockerignore`; `permissions: contents: read` |
| Локальные учётные данные Compose | Низкое | В README/`.env.example` явно указано, что значения — только для локальной разработки и не для production |
| MinIO: официальные образы/бинарники удалены | Среднее | Сборка из официального архива исходников с закреплением commit и SHA-256; при необходимости замены — отдельное решение/ADR |
| Docker-проверки не выполнены локально | Среднее | В окружении разработчика нет Docker; проверены compose config (standalone Compose), теги образов, SHA-256, standalone web и worker, тесты/typecheck/build; финальная проверка `docker compose up --build` — на машине с Docker/в ревью |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |
| Совместимость TS 6.0.3 / Node 26 / Next 16.5 | ✅ Снят | Проверено фактически в T-109: `next dev`, `next build`, `typecheck` успешны; TS 7 не требуется |
| Расползание объёма (12 крупных модулей) | Среднее | Этапность, MVP одного владельца, критерии выхода, `FEATURE_MATRIX.md` |

## Следующий шаг

ChatGPT проверяет PR #7 (T-106: `compose.yaml` с портами на `127.0.0.1`, `Dockerfile`, `docker/minio/Dockerfile`, `.dockerignore`, `.env.example`, worker keep-alive, `output: "standalone"`, проверка compose config и job `docker-smoke` в CI, документация). После ревью и merge PR #7 — следующая задача этапа 1: T-107 (базовые unit/integration/smoke E2E тесты), затем T-108 (ESLint/Prettier + pg-boss и `job_runs`).
