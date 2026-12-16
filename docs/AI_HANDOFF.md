# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-16 (этап 1 — Docker Compose, T-106)
**Этап:** 1 — каркас проекта, приватный доступ и CI (T-101, T-109, T-102, T-103, T-104, T-105 объединены в `main`; T-106 — на ревью; T-107, T-108 впереди)
**Ветка:** `feat/step-1-docker-compose` (от `main` `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`)
**Pull Request:** [#7](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/7) — `feat/step-1-docker-compose` → `main` (открыт, ожидает ревью ChatGPT; не смержен)

## 1. Что выполнено

### 1.1. Docker Compose: четыре сервиса (`compose.yaml`)

- **`postgres`**: `image: postgres:18`; `POSTGRES_DB`/`POSTGRES_USER`/`POSTGRES_PASSWORD` из env с локальными заглушками; порт `127.0.0.1:${POSTGRES_PORT:-5432}:5432` (только localhost); постоянный volume `postgres_data:/var/lib/postgresql` (в официальном образе `postgres:18` проверено: `PGDATA=/var/lib/postgresql/18/docker`, `VOLUME /var/lib/postgresql`); healthcheck `pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"` (`CMD-SHELL`, interval 5s, timeout 5s, retries 12, start_period 5s).
- **`minio`**: сборка `docker/minio/Dockerfile`; `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`; порты `127.0.0.1:${MINIO_API_PORT:-9000}:9000` и `127.0.0.1:${MINIO_CONSOLE_PORT:-9001}:9001` (только localhost); volume `minio_data:/data`; healthcheck `["CMD","curl","-fsS","http://127.0.0.1:9000/minio/health/live"]` (interval 5s, timeout 5s, retries 12, start_period 10s).
- **`migrate`**: одноразовый сервис, сборка `Dockerfile` target `migrate`; `DATABASE_URL` с хостом `postgres`; `restart: "no"`; `depends_on: postgres: condition: service_healthy`; выполняет `pnpm db:migrate` и завершается с кодом 0 только при успехе.
- **`web`**: сборка `Dockerfile` target `web`; `DATABASE_URL=postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB}` (хост — имя сервиса `postgres`), `AUTH_SECRET`; порт `127.0.0.1:${WEB_PORT:-3000}:3000` (только localhost); `depends_on: postgres: condition: service_healthy` и `migrate: condition: service_completed_successfully`; healthcheck `node -e "fetch('http://127.0.0.1:3000/api/health')..."`; `init: true`.
- **`worker`**: сборка `Dockerfile` target `worker`; `DATABASE_URL` (пока не используется скелетом; подготовлен для pg-boss в T-108); `depends_on: postgres: condition: service_healthy` (зависимость от `migrate` не добавлялась — скелет worker пока не обращается к БД); `init: true`.
- **Volumes:** `postgres_data`, `minio_data`. **Сеть:** default Compose network; сервисы обращаются друг к другу по именам `postgres`/`minio`, не через localhost. Внешних брокеров (Redis/RabbitMQ), reverse proxy и production-инфраструктуры нет. Секретов/реальных паролей в репозитории нет — только локальные заглушки (`change-me-local-*`), явно помеченные как не для production.

### 1.2. Dockerfile'ы и конфигурация сборки

- **`Dockerfile`** (root, multi-stage, `# syntax=docker/dockerfile:1.7`):
  - `base`: `node:26.15.0-bookworm-slim`, `npm install --global pnpm@12.29.0`, `PNPM_HOME`, `CI=true`, `NEXT_TELEMETRY_DISABLED=1`;
  - `deps`: копирование `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` и `package.json` всех workspace-пакетов (`apps/web`, `apps/worker`, `packages/{shared,core,db,sources,map,ui}`), затем `pnpm install --frozen-lockfile`;
  - `migrate`: `COPY . .`, `CMD ["pnpm", "db:migrate"]` — одноразовый раннер миграций для Compose-сервиса `migrate` (workspace-зависимости из `deps` + исходники + `packages/db/drizzle`);
  - `build-web`: `COPY . .` (с учётом `.dockerignore`), `pnpm --filter @stalcraft/web build`;
  - `web`: `node:26.15.0-bookworm-slim`, `NODE_ENV=production`, `PORT=3000`, `HOSTNAME=0.0.0.0`, копирование `.next/standalone` в `/app` и `.next/static` в `/app/apps/web/.next/static`, `USER node`, `CMD ["node","apps/web/server.js"]`;
  - `worker`: `node:26.15.0-bookworm-slim`, копирование `apps/worker/package.json` и `apps/worker/src`, `USER node`, `CMD ["node","apps/worker/src/index.ts"]` (Node 26 исполняет `.ts` нативно; у worker сейчас нет runtime-зависимостей — при добавлении pg-boss в T-108 stage нужно расширить).
- **`apps/web/next.config.ts`**: добавлено `output: "standalone"` — для минимального runtime-образа; `pnpm build`, `next start` и тесты продолжают работать (проверено `pnpm test:web`).
- **`docker/minio/Dockerfile`**: официальные образы и бинарники MinIO удалены (Docker Hub `minio/minio` → 404, quay.io недоступен, dl.min.io → 410 Gone; репозиторий `minio/minio` архивирован). Поэтому образ собирается из официального архива исходников закреплённого релиза: `ARG MINIO_RELEASE=RELEASE.2025-10-15T17-29-55Z`, `ARG MINIO_COMMIT=9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a`, `ARG MINIO_TARBALL_SHA256=45521908307306e925c98d629e1c17d78c8b72b6ee242b1bfb1409f7d8ee5841`; стадия `build` на `golang:1.24.8-alpine` скачивает архив, проверяет SHA-256, распаковывает и выполняет `CGO_ENABLED=0 go build -tags kqueue -trimpath -ldflags "-s -w" -o /out/minio .` (команда соответствует официальному `Makefile` MinIO); runtime — `alpine:3.22` + `ca-certificates` + `curl`, `ENTRYPOINT ["minio"]`, `CMD ["server","/data","--console-address",":9001"]`, `VOLUME ["/data"]`.
- **`.dockerignore`**: `.git`, `.github`, `.workbuddy-ai`, `node_modules`, `**/node_modules`, `.pnpm-store`, `.next`, `**/.next`, `**/.next-bak`, `.env`, `.env.*`, `coverage`, `dist`, `out`, `*.tsbuildinfo`, `next-env.d.ts` — `.env` не попадает в контекст сборки (и в standalone-образ).
- **`.env.example`**: добавлен раздел «Docker Compose local development»: `POSTGRES_DB=stalcraft`, `POSTGRES_USER=stalcraft`, `POSTGRES_PASSWORD=change-me-local-postgres`, `POSTGRES_PORT=5432`, `MINIO_ROOT_USER=stalcraft`, `MINIO_ROOT_PASSWORD=change-me-local-minio`, `MINIO_API_PORT=9000`, `MINIO_CONSOLE_PORT=9001`, `WEB_PORT=3000` (плюс существующий `AUTH_SECRET`). Явно указано, что значения локальные и не для production. `.env` остаётся в `.gitignore`.
- **`apps/worker/src/index.ts`**: добавлен минимальный keep-alive (`setInterval`) и graceful shutdown по SIGTERM/SIGINT, чтобы контейнер worker не завершался сразу после стартового лога; pg-boss и бизнес-логика не добавлялись (T-108).
- **`.github/workflows/ci.yml`**: в job `typecheck-build` добавлен шаг `docker compose config --quiet`; добавлен отдельный job **`docker-smoke`** (`ubuntu-latest`, `timeout-minutes: 30`): `docker compose config --quiet` → `docker compose up --build -d` → ожидание `healthy` для `postgres`, `minio`, `web` (до 180 с) → `GET /api/health` (`200`, `{"status":"ok"}`) и `GET /login` (`200`) → worker запущен (`State.Running=true`) и в логах есть `"service":"stalcraft-worker"` / `"event":"startup"` → запись в PostgreSQL (`ci_smoke_persistence`, `t106-smoke` = `postgres-persisted`) → bucket/object PUT+GET в MinIO через реальный S3 API (`curl --aws-sigv4 "aws:amz:us-east-1:s3"`, bucket `stalcraft-smoke`, объект `smoke/persist.txt` = `minio-smoke-persisted`) → `docker compose down` (без `-v`) → `docker compose up -d` → повторное ожидание `healthy` → проверка сохранности записи PostgreSQL и S3-объекта и `GET /api/health` = `200` → при ошибке `docker compose ps -a` и `docker compose logs --no-color --tail=300` → всегда `docker compose down -v --remove-orphans` и удаление временных файлов. Env job'а — CI-only локальные значения, не реальные секреты.

### 1.3. Документация

- `README.md`: раздел «Docker Compose (локальный запуск)» — команды `docker compose config --quiet`, `up --build`, `up --build -d`, `ps`, `logs -f`, `down`, `down -v`; порты; переменные `.env`; healthchecks/`depends_on`; bootstrap владельца после запуска; MinIO (причина сборки из исходников); worker keep-alive; `output: "standalone"`; предупреждение, что локальные учётные данные/настройки не для production; обновлён раздел CI.
- `docs/TASKS.md`: T-105 → `done` с merge commit PR #6 `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`; T-106 → `review` (ветка `feat/step-1-docker-compose`, PR #7).
- `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md` — актуализированы под T-106.

## 2. Какие файлы созданы / изменены (PR #7)

| Файл | Действие | Назначение |
|---|---|---|
| `compose.yaml` | создан | Стек `migrate`, `postgres`, `minio`, `web`, `worker`; healthchecks, `depends_on` (`web` ждёт `migrate: service_completed_successfully`), volumes, порты (все на `127.0.0.1`), локальные env-заглушки |
| `Dockerfile` | создан | Multi-stage образы `migrate` (одноразовый `pnpm db:migrate`), `web` (Next.js standalone) и `worker` (Node.js 26) |
| `docker/minio/Dockerfile` | создан | Сборка MinIO из официального архива исходников (pinned commit + SHA-256) |
| `.dockerignore` | создан | Исключение `.env`, `.git`, `node_modules`, `.next` и т. п. из контекста сборки |
| `.env.example` | изменён | Переменные Docker Compose (локальные заглушки) + пометка «не для production» |
| `apps/web/next.config.ts` | изменён | `output: "standalone"` для минимального runtime-образа web |
| `apps/worker/src/index.ts` | изменён | Keep-alive + graceful shutdown скелета worker для работы в контейнере |
| `.github/workflows/ci.yml` | изменён | Шаг `docker compose config --quiet` в job `typecheck-build`; новый job `docker-smoke` (сборка/запуск стека, healthchecks, web/login, worker, PostgreSQL и MinIO S3 API, сохранность после рестарта, очистка) |
| `README.md` | изменён | Раздел Docker Compose, команды, порты, переменные, сброс volumes, предупреждение о локальных данных, обновление CI |
| `docs/TASKS.md` | изменён | T-105 → `done` (merge commit PR #6), T-106 → `review` (PR #7) |
| `docs/PROJECT_STATUS.md` | изменён | Статус T-106, описание реализации, фактические проверки и ограничения |
| `docs/AI_HANDOFF.md` | изменён | Этот документ |

Зависимости, `pnpm-lock.yaml`, схема БД, миграции и тесты не изменялись. `main` напрямую не изменялся.

### 1.4. Исправления по ревью PR #7

- **Порты только на localhost:** в `compose.yaml` все опубликованные порты привязаны к `127.0.0.1` (`postgres` 5432, `minio` 9000/9001, `web` 3000); переменные портов и defaults сохранены; внутренняя сеть и адресация сервисов не менялись. Проверено `docker compose config` — `host_ip: 127.0.0.1` у всех четырёх портов.
- **Docker Compose smoke job в CI:** добавлен job `docker-smoke` (см. §1.2/§1.3); существующие jobs и проверки не менялись/не ослаблялись. Локально проверены `yaml-lint` и `actionlint 1.7.12` (без замечаний), `docker compose config --quiet`.

### 1.5. Исправление падения `docker-smoke` (автоматические миграции)

- **Причина:** в свежей БД не было таблицы `accounts` — `GET /login` возвращал 500 (`PostgreSQL error 42P01`), т.к. миграции при первом запуске Compose не применялись (run 49890390154).
- **Решение:** добавлен одноразовый сервис `migrate` (Dockerfile target `migrate`, `CMD ["pnpm","db:migrate"]`, `DATABASE_URL` с хостом `postgres`, `depends_on: postgres: service_healthy`, `restart: "no"`), а `web` зависит от `migrate: condition: service_completed_successfully` (плюс `postgres: service_healthy`). Миграции не запускаются внутри `web` и не выполняются параллельно. `worker` зависимость от `migrate` не добавлена: скелет worker пока не использует БД/миграции (T-108).
- **Smoke test:** добавлены ожидание завершения `migrate` (exit 0), проверка `public.accounts` и `appliedMigrations == числу записей _journal.json`; после `down` без `-v` + `up -d` снова проверяются успешный `migrate` и идемпотентность (число миграций не изменилось, `accounts` существует), затем persistence PostgreSQL/MinIO; существующие проверки worker, S3 PUT/GET, `/api/health`, `/login` сохранены.
- **Локальная проверка:** на чистой PostgreSQL 18.7 `pnpm db:migrate` дважды → `appliedMigrations: 12` оба раза, 12 записей / 12 уникальных `created_at`, `accounts` существует; `docker compose config` подтверждает `migrate` и `depends_on: migrate: service_completed_successfully` у `web`.

## 3. Какие решения приняты

- **MinIO из исходников, а не готовый образ:** официальные образы/бинарники MinIO больше не публикуются (проверено: Docker Hub 404, quay.io недоступен, dl.min.io 410 Gone), поэтому используется официальный архив исходников закреплённого релиза с проверкой SHA-256. Это исключает зависимость от неофициальных/legacy-зеркал; первая сборка образа занимает несколько минут.
- **Next.js `output: "standalone"`:** даёт минимальный runtime-образ web без pnpm/dev-зависимостей; проверено, что обычные `pnpm build`/`next start`/тесты не ломаются.
- **PostgreSQL 18 volume:** монтируется `/var/lib/postgresql` (а не `/var/lib/postgresql/data`) — в официальном образе 18 `PGDATA=/var/lib/postgresql/18/docker` и `VOLUME /var/lib/postgresql`.
- **Worker keep-alive:** без него контейнер worker завершался сразу после стартового лога; добавлен минимальный `setInterval` + обработчики SIGTERM/SIGINT. pg-boss не добавлялся (T-108).
- **`depends_on` с `condition: service_healthy`:** web зависит от postgres (реально использует БД); worker также ждёт postgres (в `DATABASE_URL` подготовлен для pg-boss в T-108; сейчас скелетом не используется).
- **Без секретов:** в Compose только локальные заглушки; `.env` исключён из Git и Docker-контекста; в CI добавлена только валидация `docker compose config --quiet`.
- **Проверка без Docker-демона:** в окружении нет Docker, поэтому вместо `up --build` проверены `docker compose config` (standalone Compose v5.8.1), теги базовых образов через Docker Hub API, SHA-256 архива MinIO, локальный запуск standalone-сервера web и worker, а также typecheck/build/тесты.

## 4. Проверки: что реально выполнено

Окружение: Windows, Node.js **v26.15.0**, pnpm **12.29.0**, TypeScript **6.0.3**, Next.js **16.5.2**, PostgreSQL **18.7** (локальный кластер `127.0.0.1:55432`), **Docker отсутствует** (нет `docker` CLI, Docker Desktop, сервиса `com.docker.service`).

| Команда / проверка | Результат |
|---|---|
| `docker-compose.exe -f compose.yaml config --quiet` (standalone Docker Compose v5.8.1) | ✅ exit 0 |
| `docker-compose.exe -f compose.yaml config` (полный рендер) | ✅ 4 сервиса, volumes, healthchecks, `depends_on`, `DATABASE_URL` с хостом `postgres`, порты и env-подстановки корректны |
| `docker-compose.exe --env-file .env.example -f compose.yaml config --quiet` | ✅ exit 0 |
| `docker compose config` — сервис `migrate` и зависимости | ✅ `migrate` с `DATABASE_URL` host `postgres`, `depends_on: postgres: service_healthy`; `web` зависит от `migrate: service_completed_successfully` и `postgres: service_healthy`; `worker` — только `postgres: service_healthy` |
| `docker compose config` — проверка `host_ip` портов | ✅ все 4 порта (`postgres` 5432, `minio` 9000/9001, `web` 3000) имеют `host_ip: 127.0.0.1`; переменные и defaults сохранены |
| `npx --yes yaml-lint compose.yaml .github/workflows/ci.yml` | ✅ «YAML Lint successful» |
| `actionlint 1.7.12` по `.github/workflows/ci.yml` | ✅ exit 0, замечаний нет |
| Docker Hub API: `node:26.15.0-bookworm-slim`, `golang:1.24.8-alpine`, `alpine:3.22`, `postgres:18` | ✅ теги существуют; у `postgres:18` проверены `PGDATA=/var/lib/postgresql/18/docker`, `VOLUME /var/lib/postgresql` |
| Архив MinIO `github.com/minio/minio/archive/9e49d5e7….tar.gz` | ✅ доступен (24 МБ), SHA-256 `45521908307306e925c98d629e1c17d78c8b72b6ee242b1bfb1409f7d8ee5841` |
| Сборка MinIO из исходников + S3 smoke (локально) | ✅ Go 1.24.8 + архив `9e49d5e7…` + `CGO_ENABLED=0 go build -tags kqueue -trimpath -ldflags "-s -w"` (≈4 мин 47 с на Windows); MinIO запущен, `/minio/health/live` OK, `curl --aws-sigv4 "aws:amz:us-east-1:s3"`: PUT bucket → 200, PUT object → 200, GET object → `minio-smoke-persisted` |
| Идемпотентность миграций (локально) | чистая БД `stalcraft_migrate_test` (PostgreSQL 18.7): `pnpm db:migrate` дважды + проверка `drizzle.__drizzle_migrations` и `public.accounts` | ✅ оба запуска `appliedMigrations: 12`; 12 записей / 12 уникальных `created_at`; `accounts` существует |
| `pnpm typecheck` | ✅ exit 0, все пакеты |
| `pnpm build` | ✅ «Compiled successfully»; маршруты `/`, `/login`, `/api/auth/{login,logout,me}`, `/api/health`; `Proxy`; создаётся `.next/standalone` |
| Локальный standalone web: `node apps/web/.next/standalone/apps/web/server.js` (env `PORT=3106`, `DATABASE_URL` на PostgreSQL 18.7, `AUTH_SECRET`) | ✅ `GET /api/health` → `200`, `Cache-Control: no-store`, `{"status":"ok"}`; `GET /login` → `200` |
| Worker: `node apps/worker/src/index.ts` (spawn, 1.5 с) | ✅ остаётся запущенным, печатает startup JSON |
| `pnpm test:web` | ✅ 1 файл, **18/18** |
| `pnpm test` | ✅ **86/86** (57 db + 11 core + 18 web) на PostgreSQL 18.7 |
| `main` не изменялся напрямую | ✅ head `main` = `d8afdf4b2dcb94a1d218557ad0c2c544c4b30872` (merge PR #6) |
| `docker-smoke` job в `.github/workflows/ci.yml` | ✅ добавлен; `yaml-lint` + `actionlint 1.7.12` — без замечаний; реальный запуск на GitHub Actions — после push ветки |

### Не выполнено в текущем окружении (нет Docker-демона)

- `docker compose up --build` / реальная сборка образов `web`, `worker`, `minio`; healthcheck PostgreSQL и MinIO в контейнерах; HTTP-запрос к web из контейнера; сохранение данных в volumes после `docker compose down` и повторного `up`. Причина: в окружении не установлен Docker (ни CLI, ни Desktop, ни сервис). Все доступные без демона проверки выполнены (см. таблицу); финальная проверка `docker compose up --build` требуется на машине с Docker/в ревью.
- Docker-образы и `docker compose up --build` локально не запускались (нет Docker-демона); при этом сборка MinIO из исходников и S3-команды проверены локально на реальном MinIO (см. таблицу).

### Запланировано (не выполнено)

- T-107 (базовые unit/integration/smoke E2E тесты; затем unit-job в CI), T-108 (ESLint/Prettier + конвенции коммитов; lint-job в CI; pg-boss и `job_runs`; после T-108 нужно расширить worker-stage Dockerfile зависимостями и, при необходимости, подключить worker к PostgreSQL).
- T-307/T-608 (будущие CHECK), отложенные таблицы, бэкапы/restore (T-802).

## 5. Что осталось / открытые вопросы

1. PR #7 ожидает ревью ChatGPT; merge выполняет владелец. PR #6 объединён в `main` (`d8afdf4b2dcb94a1d218557ad0c2c544c4b30872`).
2. Проверить `docker compose up --build`, healthchecks, HTTP web, worker и сохранность volumes на машине с Docker (в текущем окружении Docker отсутствует).
3. Отдельное решение владельца по ADR-0034 (статус `proposed`) и по подходу MinIO (сборка из официального архива исходников).
4. `main` технически не защищена (`protected: false`, ADR-0029) — решение владельца (T-904).
5. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed`.
6. PostgreSQL 18 против 19; хостинг; верификация источников; привязка фракций к сторонам; политика скриншотов/карт; `min_level`, Passkey и многократные награды вне v1.

## 6. Что требует проверки ChatGPT (ревью PR #7)

1. **Границы объёма:** только Docker Compose/Dockerfile'ы/`.dockerignore`/`.env.example`, минимальные изменения `next.config.ts` (`output: "standalone"`) и worker (keep-alive), шаг `docker compose config` в CI и документация; нет изменений зависимостей, lockfile, схемы БД, миграций, бизнес-логики; нет Redis/RabbitMQ/reverse proxy/pg-boss; `main` не изменялся; PR #7 не смержен.
2. **Compose:** 4 сервиса (`web`, `worker`, `postgres:18`, `minio`); healthchecks PostgreSQL (`pg_isready`) и MinIO (`/minio/health/live`), healthcheck web (`/api/health`); `depends_on` с `condition: service_healthy`; постоянные volumes `postgres_data` (корректный путь `/var/lib/postgresql` для postgres:18) и `minio_data`; обращение к БД по имени сервиса `postgres`; **все опубликованные порты привязаны к `127.0.0.1`** (переменные/дефолты сохранены); локальные заглушки без реальных секретов; `.env` в `.gitignore`/`.dockerignore`.
3. **Dockerfile web/worker:** multi-stage, pnpm workspace + frozen lockfile, Node 26.15.0, pnpm 12.29.0, standalone-образ без dev-зависимостей, worker на Node 26 без сборки; корректность путей и CMD.
4. **MinIO:** обоснование сборки из официального архива исходников (официальные образы/бинарники удалены), закрепление commit и SHA-256, корректность команды сборки и healthcheck.
5. **Worker keep-alive:** минимальность изменения (только удержание процесса и graceful shutdown), отсутствие pg-boss/бизнес-логики.
6. **CI:** шаг `docker compose config --quiet` в `typecheck-build`; новый job `docker-smoke` (сборка/запуск compose-стека, ожидание healthy PostgreSQL/MinIO/web, `/api/health` 200, `/login` 200, worker startup, запись PostgreSQL и S3-объект MinIO через реальный S3 API, рестарт без удаления volumes и проверка сохранности, логи при ошибке, `down -v` всегда); workflow валиден (yaml-lint + actionlint 1.7.12); существующие проверки не сломаны; job имеет timeout 30 мин и не использует реальные секреты.
7. **Документация:** README (запуск, остановка, логи, сброс volumes, порты, переменные, предупреждение о локальных данных не для production, bootstrap владельца), TASKS (T-105 → `done` с merge commit PR #6 `d8afdf4b…`, T-106 → `review`), PROJECT_STATUS, AI_HANDOFF; честно зафиксировано, что Docker-демон в окружении отсутствует и `up --build` не выполнялся.
8. **Локальные проверки:** compose config (standalone Compose v5.8.1, с `.env.example` и без), yaml-lint, actionlint, теги образов, SHA-256 архива MinIO, typecheck, build, standalone web (health 200, login 200), worker keep-alive, `pnpm test` 86/86.

## 7. Какой следующий шаг

1. ChatGPT проверяет PR #7; замечания (если есть) вносятся в ветку `feat/step-1-docker-compose`.
2. Владелец выполняет merge PR #7 в `main` (и, при возможности, проверяет `docker compose up --build` на машине с Docker).
3. Следующая задача этапа 1 — **T-107**: базовые unit/integration/smoke E2E тесты (и unit-job в CI). Затем **T-108**: ESLint/Prettier + lint-job в CI, pg-boss и `job_runs` (после чего расширить worker-stage Dockerfile зависимостями).
4. До merge PR #7 новые задачи не начинаются; `main` напрямую не изменяется.
