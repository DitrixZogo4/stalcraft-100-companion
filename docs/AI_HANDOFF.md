# AI_HANDOFF — передача контекста

> Обновляется после каждого этапа. Предназначен для независимой проверки ChatGPT через GitHub и для продолжения работы следующим исполнителем.

**Дата:** 2026-12-16 (этап 1 — каркас монорепозитория T-101 и проверка тулинга T-109)
**Этап:** 1 — каркас проекта, приватный доступ и CI (выполнены T-101 и T-109; остальные задачи этапа впереди)
**Ветка:** `feat/step-1-monorepo-skeleton` (от `main` `b31fd4c156`)
**Pull Request:** [#2](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/2) — `feat/step-1-monorepo-skeleton` → `main` (открыт, ожидает ревью ChatGPT; не смержен)

## 1. Что выполнено

### 1.1. Синхронизация документации после утверждения этапа 0 (Part A)

- Этап 0 завершён: ревизия 4 архитектуры утверждена владельцем, PR #1 объединён в `main` (merge commit `b31fd4c156`).
- `docs/DECISIONS.md`: ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены из `proposed` в `accepted`; добавлена запись о решении владельца. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 **не изменялись** и остаются `proposed`; `superseded`/`amended` (ADR-0004, ADR-0005) и ранее принятые ADR не трогались.
- `docs/TASKS.md`: T-014 и T-015 → `done`; заголовок этапа 0 — «завершён, ревизия 4 утверждена»; T-101 и T-109 → `review` (реализованы в этой ветке, ждут ревью PR #2); этап 1 отмечен текущим. Добавлены две будущие проверки БД (в этапе 1 **не реализуются**):
  - **T-307** (этап 3): `choice_consequence_revisions` — сначала зафиксировать в `DATA_MODEL.md` матрицу допустимых пар `consequence_type` ↔ целевая ссылка (`target_quest_revision_id` / `target_step_revision_id` / `target_item_revision_id` / отсутствие цели), затем CHECK и integration-тесты (положительные/отрицательные).
  - **T-608** (этап 6): `reward_items` — двустороннее соответствие `reward_type` ↔ `item_revision_id` (`reward_type = 'item'` → `item_revision_id IS NOT NULL`; иначе → `item_revision_id IS NULL`), сначала матрица в `DATA_MODEL.md`, затем CHECK и integration-тесты в обе стороны.
- `docs/ROADMAP.md`: этап 0 закрыт (включая merge PR #1), этап 1 — текущий, пункты T-101 и T-109 отмечены выполненными (PR #2 на ревью).
- `docs/PROJECT_STATUS.md`: переписан под этап 1 (статус, что сделано, таблица фактически выполненных проверок, оставшиеся задачи, открытые вопросы, риски).
- `README.md`: актуальный статус, структура монорепозитория, требования Node 26 / pnpm 12.29.0 и команды; отметка, что совместимость TS 6.0.3 подтверждена проверками T-109.

### 1.2. Каркас монорепозитория (T-101)

- Корень: `package.json` (`packageManager: pnpm@12.29.0`, `engines.node >= 26.15.0 <27`, скрипты `dev`/`build`/`start`/`worker:dev`/`worker:start`/`typecheck`, devDependency `typescript: 6.0.3`), `pnpm-workspace.yaml` (`apps/*`, `packages/*`), `pnpm-lock.yaml`, `tsconfig.base.json` (строгий TypeScript), `.nvmrc` и `.node-version` (`26.15.0`), `.gitignore` (все `.env*`, кроме шаблонов `!.env.example`, `!.env.*.example`).
- `apps/web` (`@stalcraft/web`): Next.js 16.5.2 (App Router, Turbopack), React/React-DOM 19.3.1; `app/layout.tsx` (метаданные из `APP_NAME`, `lang="ru"`), `app/page.tsx` (минимальная страница-заглушка без игровых функций), `app/globals.css`, `next.config.ts` (`reactStrictMode: true`, `transpilePackages` для `@stalcraft/*`), `tsconfig.json`; `AGENTS.md` сгенерирован `next dev` (Next 16.5) и включён в коммит, чтобы дерево оставалось чистым.
- `apps/worker` (`@stalcraft/worker`): `src/index.ts` — минимальная точка входа, печатает JSON `{"service":"stalcraft-worker","event":"startup","startedAt":...}`; `dev` — `node --watch src/index.ts`, `start` — `node src/index.ts` (Node 26 исполняет `.ts` нативно), `tsconfig.json` (NodeNext).
- `packages/shared`, `packages/core`, `packages/db`, `packages/sources`, `packages/map`, `packages/ui`: каждый пакет — `package.json` (`type: module`, `exports: { ".": "./src/index.ts" }`, скрипт `typecheck`), `tsconfig.json` (наследует `tsconfig.base.json`) и `src/index.ts` с константой-заглушкой. В `apps/web` подключён только `@stalcraft/shared`.
- Никаких игровых функций, игровых данных, миграций, аутентификации, Docker, CI, MinIO, pg-boss — согласно ограничениям задачи.

### 1.3. Проверка тулинга (T-109)

Фактически выполнена на Node.js 26.15.0 / pnpm 12.29.0 / Next.js 16.5.2 / React 19.3.1 / TypeScript 6.0.3. Все три обязательные команды (`typecheck`, `next build`, `next dev`) успешны; блокеров совместимости TS 6.0.3 с Next.js 16.5.2 нет, переход на TS 7 не требовался.

### 1.4. Точечные исправления по ревью PR #2

ChatGPT подтвердил корректность T-101 и T-109 и указал два замечания; оба исправлены в ветке `feat/step-1-monorepo-skeleton` (новый коммит в PR #2):

1. **`.gitignore`:** вместо `.env*.local` добавлены правила `.env`, `.env.*`, `!.env.example`, `!.env.*.example` — обычные файлы окружения игнорируются, шаблоны `.example` можно хранить в Git (проверено `git check-ignore`).
2. **`engines.node`:** в корневом `package.json` `>=26.0.0` → `>=26.15.0 <27` — согласовано с `.nvmrc`/`.node-version` (`26.15.0`); упоминания диапазона обновлены в `README.md`, `docs/PROJECT_STATUS.md`, `docs/AI_HANDOFF.md`.

Версии Node, Next.js, React, TypeScript не менялись; `pnpm-lock.yaml` не менялся. Повторно выполнены `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm build` — все успешны.

**Дополнение по финальному замечанию ревью (только документация):** устранено противоречие про Node.js 24. В `README.md` Node.js 26.15.x указан как текущая поддерживаемая линия проекта (формулировка о Node.js 24 как действующем запасном варианте убрана). В `docs/ARCHITECTURE.md` (§1.1) уточнено: Node.js 24 может быть совместим с отдельными зависимостями, но текущая конфигурация проекта его не поддерживает; возврат к Node.js 24 потребует отдельного решения и изменения `engines`, `.nvmrc` и `.node-version`. Та же формулировка приведена в соответствие в `docs/DECISIONS.md` (ADR-0014). `package.json`, версии зависимостей, `pnpm-lock.yaml` и исходный код не менялись.

**Последняя точечная правка (только документация):** в `docs/DECISIONS.md` (ADR-0014) устаревшая фраза о неподтверждённой совместимости заменена на фактическую: совместимость связки Node.js 26.15.0 / Next.js 16.5.2 / React 19.3.1 / TypeScript 6.0.3 подтверждена на этапе 1 (T-109) — `next dev` (HTTP 200), `next build` и `typecheck` завершились успешно. Другие файлы, версии, lockfile и исходный код не менялись.

## 2. Какие файлы созданы / изменены (PR #2)

| Файл | Действие | Назначение |
|---|---|---|
| `.gitignore` | создан | Игнор `node_modules/`, `.pnpm-store/`, `.next/`, `out/`, `dist/`, `coverage/`, `*.tsbuildinfo`, `next-env.d.ts`, всех `.env`/`.env.*` с исключениями `!.env.example`, `!.env.*.example`, служебных файлов ОС |
| `.nvmrc`, `.node-version` | созданы | Фиксация Node.js `26.15.0` |
| `package.json` | создан | Корневой манифест воркспейса, `packageManager: pnpm@12.29.0`, `engines.node >= 26.15.0 <27`, общие скрипты |
| `pnpm-workspace.yaml` | создан | Workspace `apps/*`, `packages/*` (+ автоматически добавленный pnpm `minimumReleaseAgeExclude` для `next@16.5.2` и `@next/*`) |
| `pnpm-lock.yaml` | создан | Lockfile (точные версии зависимостей) |
| `tsconfig.base.json` | создан | Строгие настройки TS (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noUnusedLocals`, `noUnusedParameters` и др.), `target ES2023`, `moduleResolution Bundler`, `noEmit` |
| `apps/web/package.json` | создан | `@stalcraft/web`: `next 16.5.2`, `react 19.3.1`, `react-dom 19.3.1`, `@stalcraft/shared workspace:*`; `@types/node 26.6.12`, `@types/react 19.3.4`, `@types/react-dom 19.3.0` |
| `apps/web/next.config.ts` | создан | `reactStrictMode`, `transpilePackages` для всех `@stalcraft/*` |
| `apps/web/tsconfig.json` | создан | Настройки Next (jsx preserve, plugin next, DOM lib, paths `@/*`) |
| `apps/web/app/layout.tsx`, `app/page.tsx`, `app/globals.css` | созданы | Минимальный layout и страница-заглушка |
| `apps/web/AGENTS.md` | создан | Сгенерирован `next dev` (Next 16.5); включён в коммит |
| `apps/worker/package.json`, `tsconfig.json`, `src/index.ts` | созданы | Минимальный воркер (JSON-лог старта), нативный запуск TS в Node 26 |
| `packages/{shared,core,db,sources,map,ui}/package.json`, `tsconfig.json`, `src/index.ts` | созданы | 6 пакетов воркспейса с заглушками (18 файлов) |
| `README.md` | изменён | Статус этапа 1, структура монорепозитория, требования и команды, отметка о подтверждённой совместимости TS 6.0.3 |
| `docs/TASKS.md` | изменён | T-014/T-015 → `done`, этап 0 завершён, T-101/T-109 → `review`, добавлены T-307 и T-608 |
| `docs/DECISIONS.md` | изменён | ADR-0014…0028 и ADR-0030…0033 → `accepted`; запись о решении владельца; остальные ADR не тронуты |
| `docs/PROJECT_STATUS.md` | изменён | Статус этапа 1, выполненные проверки, оставшиеся задачи, открытые вопросы, риски |
| `docs/ROADMAP.md` | изменён | Этап 0 закрыт, этап 1 текущий, T-101/T-109 отмечены |
| `docs/AI_HANDOFF.md` | изменён | Этот документ |

`apps/web/next-env.d.ts` и `apps/web/.next/` — генерируются Next.js и в репозиторий не входят (`next-env.d.ts` добавлен в `.gitignore`); проверено, что `pnpm typecheck` проходит без них на чистом дереве. Игровые данные, миграции, секреты не добавлялись. `main` напрямую не изменялся.

## 3. Какие решения приняты

- Новых ADR нет. Проверка T-109 подтверждает ADR-0028 (TypeScript 6.0.3 как базовый вариант): связка Node 26.15.0 / Next.js 16.5.2 / React 19.3.1 / TypeScript 6.0.3 работоспособна, переход на TS 7 не требуется.
- Стек ADR-0014 подтверждён фактически: Node.js 26 LTS (26.15.0), Next.js 16 Active LTS (16.5.2), React 19 (19.3.1), pnpm 12.29.0.
- `next-env.d.ts` не коммитится (генерируется Next.js; стандартная практика create-next-app); `apps/web/AGENTS.md`, который `next dev` создаёт и пересоздаёт, закоммичен по рекомендации самого файла, чтобы дерево оставалось чистым.
- Воркер запускается нативно через `node src/index.ts` (Node 26 исполняет TypeScript без сборки); отдельный сборщик/tsx для воркера на этом этапе не вводился.
- Пакеты `@stalcraft/*` экспортируют исходники (`./src/index.ts`) и подключаются в Next через `transpilePackages`; сборка пакетов в `dist` на этапе каркаса не настраивалась.

## 4. Проверки: что реально выполнено

Окружение: портативная сборка Node.js **v26.15.0** (`C:\Users\Ditri\tools\node-v26.15.0-win-x64`, SHA-256 сверен с официальным `SHASUMS256.txt`), pnpm **12.29.0** (установлен в эту Node), Next.js **16.5.2** (Turbopack), React **19.3.1**, TypeScript **6.0.3**, `@types/node` 26.6.12, `@types/react` 19.3.4, `@types/react-dom` 19.3.0. Системный Node по умолчанию — v22.23.4, поэтому все команды выполнялись с Node 26 в `PATH`.

| Команда | Результат |
|---|---|
| `pnpm install` | ✅ lockfile создан, воркспейс связан |
| `pnpm typecheck` (`pnpm -r --if-present typecheck`) | ✅ exit 0; все 8 пакетов (`apps/web`, `apps/worker`, `packages/*`) — Done |
| `pnpm build` (`next build`, Turbopack) | ✅ «Compiled successfully», проверка TypeScript пройдена, статические маршруты `/` и `/_not-found` |
| `next dev -p 3100` (из `apps/web`) | ✅ HTTP 200, 9847 байт; в HTML `<title>STALCRAFT 100% Companion</title>` и `<h1>STALCRAFT 100% Companion</h1>`; сервер остановлен |
| Чистая пересборка (удалены `.next` и `next-env.d.ts` → `pnpm build` → `pnpm typecheck`) | ✅ `next-env.d.ts` перегенерирован, сборка и typecheck успешны |
| `pnpm typecheck` без `next-env.d.ts` и без `.next` | ✅ exit 0 (чистое дерево проверяется) |
| `pnpm worker:start` | ✅ `{"service":"stalcraft-worker","event":"startup","startedAt":"2026-12-16T14:45:45.740Z"}` |
| `main` не изменялся напрямую | ✅ head `main` = `b31fd4c15601eb597479cd2784f5c6ff023eac43` (merge PR #1); все изменения этапа 1 — в ветке `feat/step-1-monorepo-skeleton` |

### Запланировано (не выполнено)

- Остальные задачи этапа 1: T-102 (PostgreSQL 18 + Drizzle + первая миграция), T-103 (приватный доступ email + пароль, Argon2id, сессии), T-104 (`/api/health`, layout), T-105 (CI GitHub Actions), T-106 (Docker Compose), T-107 (базовые тесты), T-108 (линтер/форматтер, pg-boss + `job_runs`).
- T-307 и T-608 (будущие проверки БД, добавлены в `TASKS.md`, в этапе 1 не реализуются).
- Integration-тесты ограничений БД (T-304, T-405, T-606, T-607, T-202, T-207), immutability-тесты (T-305, T-605), бэкапы/restore (T-802).

## 5. Что осталось / открытые вопросы

1. PR #2 ожидает ревью ChatGPT; merge выполняет владелец.
2. `main` технически не защищена (`protected: false`, ADR-0029) — решение владельца (T-904).
3. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 остаются `proposed` — нужно отдельное решение владельца.
4. PostgreSQL 18 против 19; хостинг; верификация источников; привязка фракций к сторонам; политика скриншотов/карт.
5. `min_level`, Passkey и многократные награды вне v1.

## 6. Что требует проверки ChatGPT (ревью PR #2)

1. **Границы объёма:** в PR только синхронизация документации после утверждения этапа 0, каркас монорепозитория (T-101) и проверка тулинга (T-109); нет миграций, БД, аутентификации, Docker, CI, MinIO, pg-boss, игровых функций и игровых данных.
2. **Документы:** T-014/T-015 → `done`, этап 0 завершён, этап 1 текущий; ADR-0014…0028 и ADR-0030…0033 → `accepted`, ADR-0003/0006/0007/0008/0011/0012 не изменены; ADR-0004/0005 (`superseded`/`amended`) не изменены; T-307 и T-608 добавлены как будущие проверки без реализации.
3. **Структура и настройки:** `apps/web`, `apps/worker`, `packages/{shared,core,db,sources,map,ui}` соответствуют `ARCHITECTURE.md` §2; `engines.node >= 26.15.0 <27` (согласовано с `.nvmrc`/`.node-version` = `26.15.0`), `packageManager: pnpm@12.29.0`; строгий `tsconfig.base.json`; версии в `pnpm-lock.yaml`; `next-env.d.ts` и все `.env*` (кроме `!.env.example`, `!.env.*.example`) в `.gitignore`.
4. **Проверка T-109:** достаточность фактических прогонов `pnpm typecheck`, `pnpm build`, `next dev` (HTTP 200) и `pnpm worker:start` на Node 26.15.0 / Next.js 16.5.2 / TypeScript 6.0.3; отсутствие необходимости в TS 7.
5. **Процесс:** `main` не изменялся напрямую; PR #2 открыт в `main` и не смержен; секретов, игровых данных и выдуманных фактов нет.

## 7. Какой следующий шаг

1. ChatGPT проверяет PR #2; замечания (если есть) вносятся в ветку `feat/step-1-monorepo-skeleton`.
2. Владелец выполняет merge PR #2 в `main`.
3. Следующая задача этапа 1 — **T-102**: PostgreSQL 18 + Drizzle + первая миграция ключевых таблиц (строгие CHECK `guide_version_items` с `note` и `checklist_items`, `source_id NOT NULL`/`RESTRICT`, seed `manual_owner_observation`, составные FK, ревизии сущностей, кампании наград). Затем T-103…T-108.
4. До merge PR #2 новые задачи не начинаются; `main` напрямую не изменяется.
