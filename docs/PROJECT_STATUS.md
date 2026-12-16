# PROJECT STATUS — STALCRAFT 100% COMPANION

**Дата обновления:** 2026-12-16 (этап 1 — каркас монорепозитория и проверка тулинга)
**Текущий этап:** 1 — каркас проекта, приватный доступ и CI
**Ветка:** `feat/step-1-monorepo-skeleton` → PR [#2](https://github.com/DitrixZogo4/stalcraft-100-companion/pull/2) в `main` (открыт, ожидает ревью ChatGPT)
**Статус архитектуры:** ✅ ревизия 4 утверждена владельцем; ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`; PR #1 объединён в `main` (merge commit `b31fd4c156`).

## Сводка

| Направление | Статус | Комментарий |
|---|---|---|
| Проектная документация | ✅ Готово (ревизия 4 утверждена) | README + 10 документов в `docs/`; этап 0 завершён |
| Архитектура | ✅ Утверждена (ревизия 4) | Модульный монолит Next.js 16 + PostgreSQL 18 + воркер на pg-boss |
| Модель данных | ✅ Утверждена (ревизия 4) | `source_id NOT NULL`, составной FK историй наград, исторические ссылки на ревизии, уточнённый CHECK `note` |
| Система достоверности источников | ✅ Спроектирована и утверждена | Уровни S0–S4, статусы claim, seed `manual_owner_observation` |
| План автообновления | ✅ Спроектирован и утверждён | Мониторинг → дифф → impact → ревью → новая версия гайда; `job_runs` |
| План тестирования и бэкапов | ✅ Спроектированы и утверждены | Unit/contract/integration/data-quality/immutability/E2E/restore |
| Каркас монорепозитория (T-101) | 🟡 Выполнен, на ревью | `apps/web`, `apps/worker`, `packages/{shared,core,db,sources,map,ui}`, pnpm workspace + lockfile, строгий TS |
| Совместимость тулинга (T-109) | ✅ Подтверждена фактически | Node 26.15.0, pnpm 12.29.0, Next.js 16.5.2, React 19.3.1, TypeScript 6.0.3: `typecheck`, `next build`, `next dev` успешны |
| Код игровых модулей | ⛔ Не начат | Только каркас и заглушки; игровых данных нет |
| БД, миграции, аутентификация, CI, Docker | ⛔ Не начаты | Задачи T-102…T-108 — следующие в этапе 1 |
| GitHub-инфраструктура | ✅ Настроена | Официальный `github-official` MCP, Fine-grained PAT в Credential Manager |
| Техническая защита `main` | ⚠️ Отсутствует | API: `protected: false`; действует организационный контроль (ADR-0029) |

## Этап 0 — завершён

- Ревизия 4 архитектуры согласована ChatGPT и утверждена владельцем; PR #1 объединён в `main` (merge commit `b31fd4c156`).
- ADR-0014…ADR-0028 и ADR-0030…ADR-0033 переведены в `accepted`. ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012 оставлены в `proposed` до отдельного решения владельца.
- `TASKS.md`: T-014 и T-015 → `done`, этап 0 отмечен завершённым; добавлены будущие проверки БД T-307 (`choice_consequence_revisions`: матрица `consequence_type` ↔ целевая ревизия → CHECK + integration-тесты) и T-608 (`reward_items`: двустороннее соответствие `reward_type` ↔ `item_revision_id` → CHECK + integration-тесты). В этапе 1 они не реализуются.
- `ROADMAP.md`, `PROJECT_STATUS.md`, `AI_HANDOFF.md`, `README.md` синхронизированы с фактом утверждения и merge PR #1.

## Что сделано в этапе 1 (PR #2)

1. **Каркас монорепозитория (T-101).**
   - Корень: `package.json` (`packageManager: pnpm@12.29.0`, `engines.node >= 26.15.0 <27`, скрипты `dev`/`build`/`start`/`worker:dev`/`worker:start`/`typecheck`), `pnpm-workspace.yaml` (`apps/*`, `packages/*`), `pnpm-lock.yaml`, `tsconfig.base.json` (строгий TypeScript), `.nvmrc` и `.node-version` (`26.15.0`), `.gitignore` (все `.env*`, кроме шаблонов `!.env.example`, `!.env.*.example`).
   - `apps/web` (`@stalcraft/web`): Next.js 16.5.2 (App Router, Turbopack), React 19.3.1, `app/layout.tsx`, `app/page.tsx` (заглушка), `app/globals.css`, `next.config.ts` (`reactStrictMode`, `transpilePackages` для `@stalcraft/*`), `tsconfig.json`.
   - `apps/worker` (`@stalcraft/worker`): точка входа `src/index.ts` — стартовая JSON-строка в stdout; запуск `node src/index.ts` (Node 26 исполняет `.ts` нативно), `dev` — `node --watch`.
   - `packages/shared`, `packages/core`, `packages/db`, `packages/sources`, `packages/map`, `packages/ui`: пакеты воркспейса с `exports: { ".": "./src/index.ts" }`, `tsconfig.json` и заглушкой `src/index.ts`.
2. **Проверка тулинга (T-109)** — фактически выполнена на Node 26.15.0 / pnpm 12.29.0 / Next.js 16.5.2 / React 19.3.1 / TypeScript 6.0.3; блокеров совместимости нет, переход на TS 7 не требовался (см. таблицу ниже).
3. **Синхронизация документации после утверждения этапа 0** (Part A) — `TASKS.md`, `DECISIONS.md`, `PROJECT_STATUS.md`, `ROADMAP.md`, `AI_HANDOFF.md`, `README.md`.

## Фактически выполненные проверки этапа 1

Окружение: Node.js **v26.15.0** (портативная сборка, SHA-256 сверен с `nodejs.org/dist/v26.15.0/SHASUMS256.txt`), pnpm **12.29.0**, Next.js **16.5.2** (Turbopack), React **19.3.1**, TypeScript **6.0.3**, `@types/node` 26.6.12, `@types/react` 19.3.4, `@types/react-dom` 19.3.0.

| Проверка | Команда | Результат |
|---|---|---|
| Установка зависимостей | `pnpm install` | ✅ lockfile создан (`pnpm-lock.yaml`), воркспейс связан |
| Typecheck всех пакетов | `pnpm typecheck` (`pnpm -r --if-present typecheck`) | ✅ exit 0, все 8 пакетов (`@stalcraft/*`) без ошибок |
| Production-сборка | `pnpm build` (`next build`, Turbopack) | ✅ «Compiled successfully», TypeScript проверен, статические маршруты `/` и `/_not-found` |
| Dev-сервер | `next dev -p 3100` (из `apps/web`) | ✅ HTTP 200, 9847 байт; `<title>STALCRAFT 100% Companion</title>`, `<h1>STALCRAFT 100% Companion</h1>` |
| Чистая пересборка | удалены `.next` и `next-env.d.ts`, затем `pnpm build` и `pnpm typecheck` | ✅ `next-env.d.ts` перегенерирован, сборка и typecheck успешны |
| Воркер | `pnpm worker:start` | ✅ `{"service":"stalcraft-worker","event":"startup","startedAt":"2026-12-16T14:45:45.740Z"}` |
| `main` не изменялся напрямую | GitHub API `commits?sha=main` | ✅ head `b31fd4c156` (merge PR #1); изменения этапа 1 — только в ветке `feat/step-1-monorepo-skeleton` |

## Запланированные (ещё не выполненные) проверки и задачи

- Этап 1 (следующие задачи, вне PR #2): T-102 PostgreSQL 18 + Drizzle + первая миграция (строгие CHECK с `note`, `source_id NOT NULL`/`RESTRICT`, seed `manual_owner_observation`, составные FK, кампании наград); T-103 приватный доступ (email + пароль, Argon2id, сессии); T-104 `/api/health`; T-105 CI; T-106 Docker Compose; T-107 базовые тесты; T-108 линтер/форматтер + pg-boss и `job_runs`.
- Integration-тесты CHECK `guide_version_items` (P1–P7, N1–N13) и `checklist_items` на PostgreSQL 18 (T-304, T-405).
- Негативный тест составного FK `(campaign_revision_id, campaign_id)` (T-606).
- Тесты исторической точности ссылок (T-607).
- Тесты `source_id NOT NULL`/`RESTRICT`, seed `manual_owner_observation`, запрета подтверждения без доказательства (T-102, T-202, T-207).
- Immutability-тесты после патчей (T-305, T-605).
- Будущие проверки БД (не реализуются в этапе 1): T-307 — матрица `choice_consequence_revisions.consequence_type` ↔ целевая ревизия, затем CHECK и integration-тесты; T-608 — двустороннее соответствие `reward_items.reward_type` ↔ `item_revision_id`, затем CHECK и integration-тесты.
- Бэкапы/restore (`backup-verify`) — T-802.

## Открытые вопросы (требуют решения владельца)

1. Подтвердить состав фракций и их привязку к сторонам по проверенным источникам.
2. Определить хостинг приложения.
3. Утвердить политику использования скриншотов и источников карт.
4. Утвердить приоритет наполнения контентом после этапа 2.
5. Подтвердить выбор PostgreSQL 18 против PostgreSQL 19.
6. Решить вопрос технической защиты `main` (апгрейд GitHub-плана или организационный контроль, ADR-0029, T-904).
7. Утвердить отказ от Passkey и `min_level` в v1.
8. Отдельным решением утвердить или отклонить оставшиеся `proposed` ADR: ADR-0003, ADR-0006, ADR-0007, ADR-0008, ADR-0011, ADR-0012.

## Риски

| Риск | Влияние | Митигация |
|---|---|---|
| Устаревание данных после патчей | Высокое | Мониторинг источников, `needs_review`, ревизии + снимки гайдов, исторические ссылки на ревизии |
| Недостоверные данные сообщества | Высокое | Уровни источников, `DISPUTED`, запрет подтверждений без доказательств, ограничение `manual_owner_observation` |
| Блокировка/ограничение источников при парсинге | Среднее | Соблюдение robots.txt/лимитов, адаптеры с ретраями, ручной ввод |
| Потеря пользовательского прогресса | Высокое | Экспорт, бэкапы, restore-тесты, обратимые миграции |
| Правовые ограничения по ассетам и картам | Среднее | `map_sources` с лицензией/атрибуцией, собственные скриншоты |
| Сложность модели ревизий и снимков | Среднее | Чёткие инварианты, immutability-тесты в CI, триггеры БД |
| Отсутствие технической защиты `main` | Среднее | Организационный контроль; владелец может включить rulesets на платном плане |
| Совместимость TS 6.0.3 / Node 26 / Next 16.5 | ✅ Снят | Проверено фактически в T-109: `next dev`, `next build`, `typecheck` успешны; TS 7 не требуется |
| Расползание объёма (12 крупных модулей) | Среднее | Этапность, MVP одного владельца, критерии выхода, `FEATURE_MATRIX.md` |

## Следующий шаг

ChatGPT проверяет PR #2 (каркас монорепозитория T-101, проверка тулинга T-109, синхронизация документации). После ревью и merge PR #2 — следующая задача этапа 1: T-102 (PostgreSQL 18 + Drizzle + первая миграция ключевых таблиц с seed `manual_owner_observation` и строгими ограничениями), затем T-103…T-108.
