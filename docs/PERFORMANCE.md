# PERFORMANCE — бюджеты и методика T-804

> Документ фиксирует начальные бюджеты производительности и методику измерения **до** проведения измерений T-804 (коммит с этим файлом создан до запуска baseline benchmark). Бюджеты не изменяются задним числом ради получения «зелёного» результата.

## 1. Область T-804

- **Часть A (реально реализованный функционал):** приватные маршруты мониторинга `/monitoring`, `GET /api/monitoring/overview`, `GET /api/monitoring/job-runs`, включая фильтры `status`, `jobType`, `sourceId`, `from`, `to`, сортировку `started_at DESC, id DESC` и пагинацию `page`/`pageSize` (включая глубокий OFFSET).
- **Часть B (schema-level benchmark):** таблицы карты `map_sources → map_layers → map_markers → map_marker_revisions`. Интерактивная карта, MapLibre, HTTP map API и UI карты в приложении **отсутствуют** (`packages/map/src/index.ts` — заглушка), поэтому запросы карты являются **reference SQL / schema-level benchmark** по документированному сценарию `docs/FEATURE_MATRIX.md` (строка 7: текущие маркеры выбранных слоёв, нормализованный bounding box, тип маркера и регион). Это **не** нагрузочное тестирование карты end-to-end.

## 2. Начальные бюджеты (SLO) T-804

### 2.1. Monitoring HTTP при 10 параллельных клиентах

| Метрика                                  | Бюджет    |
| ---------------------------------------- | --------- |
| `/api/monitoring/job-runs` p95           | ≤ 500 ms  |
| `/api/monitoring/job-runs` p99           | ≤ 1000 ms |
| `/api/monitoring/overview` p95           | ≤ 750 ms  |
| `/api/monitoring/overview` p99           | ≤ 1500 ms |
| HTTP error rate (все monitoring запросы) | ≤ 1%      |

Бюджет страницы `/monitoring` (SSR: overview + история + HTML) задан как **информационный ориентир** (p95 ≤ 2000 ms, p99 ≤ 4000 ms) и не является блокирующим критерием приёмки T-804: страница рендерит все источники без пагинации, и её оптимизация требует отдельного продуктового решения (см. ограничения). Ошибки страницы входят в общий HTTP error rate.

### 2.2. Map schema reference SQL при 10 параллельных клиентах

| Метрика    | Бюджет   |
| ---------- | -------- |
| SQL p95    | ≤ 150 ms |
| SQL p99    | ≤ 500 ms |
| SQL errors | 0        |

## 3. Объёмы синтетических данных

### 3.1. Полный benchmark (локальный/ручной запуск, `pnpm perf:t804`)

- `sources`: 5 000 синтетических источников (`code = perf_test_source_<n>`, URL только `example.invalid`, `fetch_config` без секретов);
- `monitor_jobs`: 5 000 заданий (по одному на источник, разные `is_enabled`, `timezone`);
- `job_runs`: 100 000 записей за ~90 суток: разные `status` (ok/error/skipped/running), все значения `job_type`, разные `monitor_job_id` (часть запусков без задания), разные `started_at`, `stats`, безопасные `error`;
- карта: 3 `map_sources`, 8 `map_layers` (6 активных, 2 архивных), 50 000 `map_markers`, 110 000 `map_marker_revisions` (2 ревизии на маркер, у каждого 5-го — 3), `is_current = true` только у последней ревизии; разные `marker_type` (все значения ENUM), `region_code`, `x_norm`/`y_norm` в `0..1`; `source_id` ревизий — синтетический источник.

### 3.2. Performance smoke для CI (`pnpm perf:t804 --smoke`)

- `sources`: 200, `monitor_jobs`: 200, `job_runs`: 2 000; карта: 3 `map_sources`, 5 `map_layers` (4 активных, 1 архивный), 1 600 `map_markers`, 3 520 `map_marker_revisions`.
- Нагрузка: 3 параллельных клиента, прогрев 5 запросов, 1 измерение × 20 запросов на сценарий; SQL — 20 запросов.
- Smoke предназначен для детерминированной проверки корректности (формы ответов, фильтры, сортировка, пагинация, reference SQL, cleanup) и грубой проверки работоспособности. Пороги smoke — только санити-пороги против явной деградации (job-runs p95 ≤ 3000 ms, overview p95 ≤ 5000 ms, `/monitoring` p95 ≤ 6000 ms, map SQL p95 ≤ 2000 ms, error rate 0%, p99 в smoke не проверяется), а не SLO из §2.

## 4. Конфигурация нагрузки и методика

- Инструмент: `scripts/perf/t804-benchmark.mts` (`pnpm perf:t804`), только встроенные средства Node.js + существующие зависимости проекта; новых зависимостей нет.
- Отдельная временная БД `stalcraft_perf_<12 hex>` на локальном PostgreSQL 18 создаётся из maintenance-БД `postgres` (`CREATE DATABASE ... TEMPLATE template0`), миграции применяются штатным `applyMigrations`; удаление — `DROP DATABASE ... WITH (FORCE)` только для БД, созданной этим запуском, в `finally`. Хост обязан быть локальным (`127.0.0.1`/`localhost`/`::1`), имя БД проверяется по шаблону.
- HTTP-нагрузка идёт на реальный production-сервер Next.js (`next start`, свободный локальный порт) с `DATABASE_URL` на временную БД и тестовым `AUTH_SECRET`; используется реальная сессия владельца (cookie `stalcraft_session`), созданная через `bootstrapOwner` + `createSession`.
- Для каждого HTTP-сценария (кроме страницы): прогрев 30 запросов (не учитывается), затем 3 независимых измерения по 120 запросов при 10 параллельных клиентах; фиксируются p50/p95/p99, throughput (запросов/с), число ошибок. Страница `/monitoring` при 5 000 источниках возвращает ~37 МБ HTML, поэтому для неё отдельный облегчённый профиль: 3 параллельных клиента, прогрев 3 запроса, 3 измерения по 12 запросов (полный профиль 120×10×3 передал бы ~13 ГБ и занял бы много минут); её бюджет — информационный. Итоговые значения — по объединённой выборке всех измерений; процентили — методом ближайшего ранга (`sorted[ceil(p/100 * n) - 1]`).
- Для reference SQL карты: 10 параллельных клиентов, прогрев 30 запросов, 3 измерения по 200 запросов; процентили так же; ошибки — исключения SQL.
- Ошибка HTTP — исключение fetch или статус вне `2xx`; тело ответа полностью читается до фиксации времени.
- `EXPLAIN (ANALYZE, BUFFERS)` выполняется для ключевых SQL: список истории по умолчанию, count с фильтрами, глубокий OFFSET, LATERAL-запросы overview, summary за 24 ч, reference SQL карты.
- Benchmark завершается с ненулевым кодом, если обязательный бюджет §2 не выполнен (для smoke — если не выполнены smoke-пороги или проверки корректности).
- Фиксируемые версии: Node.js 26.15.x, pnpm 12.29.0, Next.js 16.5.2, PostgreSQL 18.x, TypeScript 6.0.3; параметры PostgreSQL и дата запуска фиксируются в отчёте и в `docs/PROJECT_STATUS.md`.

## 5. Сценарии monitoring

1. `job-runs-default`: `GET /api/monitoring/job-runs` (page 1, pageSize 20);
2. `job-runs-page100`: `?pageSize=100`;
3. `job-runs-deep-page`: `?page=1000&pageSize=100` (offset 99 900);
4. `job-runs-status-error`: `?status=error&pageSize=50`;
5. `job-runs-job-type`: `?jobType=change_detect&pageSize=50`;
6. `job-runs-source`: `?sourceId=<синтетический источник>&pageSize=50`;
7. `job-runs-date-range`: `?from=<D-7>&to=<D>&pageSize=50`;
8. `job-runs-combined`: `?status=error&jobType=source_monitor&from=<D-7>&to=<D>&page=1&pageSize=50`;
9. `overview`: `GET /api/monitoring/overview`;
10. `monitoring-page`: `GET /monitoring` (HTML, SSR).

## 6. Reference SQL карты (schema-level benchmark)

```sql
select r.id,
       r.marker_id,
       m.layer_id,
       r.marker_type,
       r.title,
       r.x_norm,
       r.y_norm,
       r.region_code
  from map_marker_revisions r
  join map_markers m on m.id = r.marker_id
  join map_layers l on l.id = m.layer_id
 where r.is_current = true
   and l.archived_at is null
   and m.archived_at is null
   and l.code = any($1::text[])
   and r.marker_type = any($2::marker_type[])
   and r.region_code = any($3::text[])
   and r.x_norm between $4 and $5
   and r.y_norm between $6 and $7
 order by r.marker_type asc, r.region_code asc, r.id asc
 limit $8
```

Параметры: 3 активных слоя (`perf_layer_1..3`), 3 типа маркеров (`stash`, `secret`, `collectible`), 3 региона (`region_a..c`), bbox `[0.10, 0.70] × [0.10, 0.70]`, `limit = 5000`.

## 7. Ограничения методики

- Измерения выполняются на локальной машине с локальным PostgreSQL 18 (не production); абсолютные значения зависят от железа, ОС и настроек PostgreSQL.
- Реальные источники по HTTP не опрашиваются; `manual_owner_observation` не затрагивается; используются только синтетические данные.
- Reference SQL карты проверяет только схему и индексы БД; end-to-end нагрузочный тест карты (HTTP API/UI/MapLibre) возможен только после реализации карты и остаётся открытым до её появления.
- Возможные индексы для карты, не подтверждённые реальным query pattern в коде, не добавляются в миграции; они могут быть измерены в одноразовой БД как предложение в отчёте.
