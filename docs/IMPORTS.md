# IMPORTS — импорт утверждений (`claims`) из JSON/YAML (T-204)

> Документ описывает формат файла импорта, лимиты, правила валидации, контракт отчёта и границы безопасности импортёра утверждений. Все примеры в документе — **синтетические** (зарезервированные имена `example.*`, домен `example.invalid`, вымышленные UUID и значения); они не являются игровыми данными.

## 1. Назначение и границы

Импортёр (`packages/core/src/imports`, API `/api/imports/claims/*`, страница `/imports`) импортирует **только** утверждения `claims` вместе с доказательствами `claim_sources`:

- работает только с существующими моделями и сервисами (`createClaim` из T-202, правила валидации `parseCreateClaimInput`);
- поддерживает все 12 типизированных субъектов `CLAIM_SUBJECT_TYPES` (предмет, фракция, задание, шаг, вариант диалога, последствие выбора, награда шага, связь задания, условие шага, маркер карты, коллекция, ревизия кампании наград);
- **не** создаёт игровые сущности и ревизии, **не** создаёт источники и снапшоты, **не** меняет конфигурацию источников;
- **не** повышает `confidence` и **не** вызывает `reviewClaim`: новые утверждения всегда создаются в статусе `unconfirmed`;
- **не** выполняет сетевых запросов к игровым источникам, **не** опрашивает `manual_owner_observation` и **не** активирует неактивные источники;
- **не** публикует ничего автоматически;
- не использует общую транзакцию на весь файл: каждая валидная запись создаётся в отдельной транзакции через существующий путь записи `createClaim` (`createClaimInTransaction`), в той же транзакции сохраняется строка журнала операции импорта;
- Apply идемпотентен на стороне сервера по ключу `idempotencyKey` владельца (см. §5.2): повтор с тем же ключом и тем же файлом не создаёт дубликаты, а возвращает сохранённый результат;
- детали `claim` считываются до `COMMIT`, поэтому Apply никогда не возвращает `failed` для утверждения, которое фактически уже закоммичено; неопределённый результат `COMMIT` сверяется по durable-журналу `claim_import_operation_rows` (`(operation_id, row_number)`), а при недоступной БД операция остаётся `in_progress` и возвращается безопасная повторяемая ошибка `503 operation_pending` (см. §5.1).

Ошибка одной записи не отменяет импорт остальных записей и не роняет импорт: отчёт формируется отдельно по каждой записи.

## 2. Формат файла

Файл — один документ JSON или YAML со строгой корневой структурой:

```json
{
  "schemaVersion": 1,
  "kind": "claims",
  "records": []
}
```

| Поле            | Обязательно | Правило                                                                          |
| --------------- | ----------- | -------------------------------------------------------------------------------- |
| `schemaVersion` | да          | Число, строго `1`. Иное значение — файловая ошибка `unsupported_schema_version`. |
| `kind`          | да          | Строка, строго `"claims"`. Иное значение — `invalid_kind`.                       |
| `records`       | да          | Массив объектов записей, не более 500 элементов (`too_many_records`).            |

Неизвестные поля на корневом уровне и на уровне записи **отклоняются**, а не игнорируются (`unknown_field`). Служебные/системные поля сервера отклоняются с кодом `immutable_field`: `id`, `createdAt`/`created_at`, `updatedAt`/`updated_at`, `verifiedAt`/`verified_at`, `verifiedBy`/`verified_by`, `needsReview*`, `claimHistory`/`claim_history`/`history`, `evidenceCount`, `claimId`, `reviewerId`, `reviewedBy`, `reviewer`, `actorId`, `actorAccountId`, `accountId`, `changedBy`, `changeEventId`, `requestId`, `auditLog`/`audit_log`. Полиморфные колонки субъекта (`item_revision_id`, `faction_revision_id` и т. п.) отклоняются с кодом `subject_field_not_allowed` — используйте `subject.type` + `subject.revisionId`.

### 2.1. Запись (`records[i]`)

| Поле         | Обязательно | Правило                                                                                                                                                                                                                              |
| ------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claimKey`   | да          | Строка 2–100 символов, `^[a-z][a-z0-9_.-]{1,99}$` (правила T-202, код `invalid_claim_key`).                                                                                                                                          |
| `subject`    | да          | Объект `{ "type": "<тип субъекта>", "revisionId": "<uuid>" }`.                                                                                                                                                                       |
| `value`      | да          | Произвольное JSON-совместимое значение (объект, массив, строка, число, boolean, null), не более 8192 символов JSON (`value_too_large`); `NaN`/`Infinity`, даты YAML-объекты, бинарные значения отклоняются (`invalid_value`).        |
| `confidence` | нет         | Может отсутствовать (тогда `unconfirmed`) или быть строго `"unconfirmed"`. Любое другое значение (`verified_official`, `verified_multi`, `community`, `disputed`, `outdated`) отклоняет запись с кодом `confidence_review_required`. |
| `notes`      | нет         | Строка до 2000 символов (`invalid_notes`).                                                                                                                                                                                           |
| `evidence`   | да          | Массив из 1–20 элементов (`evidence_required`, `evidence_limit_exceeded`). Каждый элемент — объект доказательства.                                                                                                                   |

Допустимые `subject.type` (все 12):

`quest_revision_id`, `quest_step_revision_id`, `dialogue_option_revision_id`, `choice_consequence_revision_id`, `step_reward_revision_id`, `quest_edge_revision_id`, `step_condition_revision_id`, `map_marker_revision_id`, `collectible_revision_id`, `item_revision_id`, `faction_revision_id`, `reward_campaign_revision_id`.

### 2.2. Доказательство (`records[i].evidence[j]`)

| Поле         | Обязательно | Правило                                                                                                                                                                                                                 |
| ------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sourceId`   | да          | UUID существующего источника (`sources.id`). Неактивные источники допустимы; импорт их не активирует.                                                                                                                   |
| `snapshotId` | нет         | `null`/отсутствует или UUID существующего снапшота, принадлежащего **тому же** `sourceId` (проверка `snapshot_not_found`, `snapshot_source_mismatch`; в БД дополнительно действует составной FK).                       |
| `url`        | да          | `http(s)`-URL без credentials, до 2048 символов. Для источника `manual_owner_observation` — строго `manual://owner-observation`; для остальных источников `manual:`-URL запрещён (`manual_url_requires_manual_source`). |
| `quote`      | нет         | Строка до 4000 символов (`invalid_quote`).                                                                                                                                                                              |
| `locator`    | нет         | Строка до 1000 символов (`invalid_locator`).                                                                                                                                                                            |
| `seenAt`     | нет         | ISO-8601 дата-время с часовым поясом, например `2026-12-20T10:00:00Z` (`invalid_seen_at`).                                                                                                                              |

Для `manual_owner_observation` обязательно непустое описание наблюдения: `quote` или `locator` (код `manual_observation_description_required`). Доказательства одного источника могут повторяться (несколько строк `claim_sources` на один `source_id`).

### 2.3. Пример JSON (синтетический)

```json
{
  "schemaVersion": 1,
  "kind": "claims",
  "records": [
    {
      "claimKey": "example.item.vendor_price",
      "subject": {
        "type": "item_revision_id",
        "revisionId": "0199f0a0-0000-7000-8000-000000000101"
      },
      "value": { "price": 1200, "currency": "rub" },
      "notes": "Синтетический пример для документации.",
      "evidence": [
        {
          "sourceId": "0199f0a0-0000-7000-8000-000000000201",
          "snapshotId": "0199f0a0-0000-7000-8000-000000000301",
          "url": "https://example.invalid/guide/items",
          "quote": "Синтетическая цитата из тестового источника.",
          "locator": "раздел 2, абзац 1",
          "seenAt": "2026-12-20T10:00:00Z"
        }
      ]
    },
    {
      "claimKey": "example.faction.side_note",
      "subject": {
        "type": "faction_revision_id",
        "revisionId": "0199f0a0-0000-7000-8000-000000000102"
      },
      "value": "synthetic-note",
      "confidence": "unconfirmed",
      "evidence": [
        {
          "sourceId": "0199f0a0-0000-7000-8000-000000000202",
          "url": "https://example.invalid/guide/factions",
          "locator": "таблица 1"
        }
      ]
    }
  ]
}
```

### 2.4. Пример YAML (синтетический)

```yaml
schemaVersion: 1
kind: claims
records:
  - claimKey: example.item.vendor_price
    subject:
      type: item_revision_id
      revisionId: 0199f0a0-0000-7000-8000-000000000101
    value:
      price: 1200
      currency: rub
    notes: Синтетический пример для документации.
    evidence:
      - sourceId: 0199f0a0-0000-7000-8000-000000000201
        snapshotId: 0199f0a0-0000-7000-8000-000000000301
        url: https://example.invalid/guide/items
        quote: Синтетическая цитата из тестового источника.
        locator: раздел 2, абзац 1
        seenAt: "2026-12-20T10:00:00Z"
```

## 3. Парсер (`packages/core/src/imports/parse.ts`)

- **JSON** — строгий `JSON.parse`; синтаксическая ошибка → файловая ошибка `invalid_file` («The file is not valid JSON.»), процесс не падает.
- **YAML** — пакет `yaml` v2.9.1 (точная версия закреплена в `packages/core/package.json` и `pnpm-lock.yaml`), схема `core` (YAML 1.2), `customTags: []`, `resolveKnownTags: false`, `uniqueKeys: true`, `stringKeys: true`, `strict: true`.
  - пользовательские теги запрещены (`unsupported_yaml_tag`);
  - дублирующиеся ключи маппинга запрещены (`duplicate_key`);
  - несколько документов в одном файле запрещены (`multiple_documents`);
  - алиасы ограничены (`CLAIM_IMPORT_MAX_YAML_ALIASES = 50`) и чрезмерная вложенность/разворачивание алиасов отклоняются (`file_too_complex`);
  - синтаксическая ошибка → `invalid_file` с безопасным сообщением «The file is not valid YAML (line N, column M).» без текста файла.
- Парсер не смешивает разбор текста, доменную валидацию и запись в БД: `parse.ts` → `validation.ts` → `preflight.ts` → `service.ts`.
- Файловые ошибки (разбор, корень, версия, `kind`, `records`) возвращают `{ ok: false, error, issues }`; ошибки схемы записи всегда содержат номер записи (`rowNumber`, нумерация с 1) и путь к полю (`path`).

## 4. Лимиты

| Константа                              | Значение           | Смысл                                                     |
| -------------------------------------- | ------------------ | --------------------------------------------------------- |
| `CLAIM_IMPORT_MAX_FILE_BYTES`          | `262144` (256 КиБ) | Максимальный размер текста файла в байтах UTF-8.          |
| `CLAIM_IMPORT_MAX_RECORDS`             | `500`              | Максимум записей в одном файле.                           |
| `CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD` | `20`               | Максимум доказательств в одной записи.                    |
| `CLAIM_IMPORT_MAX_YAML_ALIASES`        | `50`               | Максимум разворачиваний YAML-алиасов в документе.         |
| `CLAIM_IMPORT_MAX_FILE_ISSUES`         | `10`               | Максимум файловых замечаний, возвращаемых за один разбор. |
| `CLAIM_IMPORT_SCHEMA_VERSION`          | `1`                | Поддерживаемая версия формата.                            |
| `CLAIM_IMPORT_KIND`                    | `"claims"`         | Поддерживаемый вид импорта.                               |

Лимиты длины полей сохраняются из T-202: `claimKey` 2–100, `notes` ≤ 2000, `value` ≤ 8192 символов JSON, `url` ≤ 2048, `quote` ≤ 4000, `locator` ≤ 1000. Лимит HTTP-запроса к API импорта (`IMPORTS_MAX_BODY_BYTES = 3 × 256 КиБ`) учитывает JSON-обёртку `{ format, content }` / `{ format, content, idempotencyKey }` и экранирование. Тело запроса читается потоково с подсчётом фактически полученных байтов и немедленной отменой чтения при превышении лимита (см. §7).

## 5. Preview и Apply

Оба режима заново разбирают и валидируют файл на сервере.

- **Preview (dry-run)** — `previewClaimsImport` / `POST /api/imports/claims/preview`: разбор, валидация документа и каждой записи, read-only проверки ссылок в БД (существование источников, снапшотов, принадлежность снапшота источнику, существование ревизии субъекта, правила `manual_owner_observation`). В БД **ничего не пишется**, `createClaim` не вызывается. В отчёте валидные записи имеют статус `success` и `claimId: null`.
- **Apply** — `applyClaimsImport` / `POST /api/imports/claims/apply`: повторный разбор и валидация, затем каждая валидная запись независимо создаётся через `createClaim` (одна транзакция на запись). Доменные ошибки (`source_not_found`, `snapshot_not_found`, `snapshot_source_mismatch`, `subject_not_found`, `manual_source_url_mismatch`, `manual_url_requires_manual_source`, `manual_observation_description_required`, `confidence_review_required` и др.) отображаются в ошибки конкретной записи; ранее импортированные записи не откатываются.
- **Неожиданная инфраструктурная ошибка** (сбой БД/соединения): обработка безопасно останавливается. Запись, на которой произошёл сбой, получает статус `failed` с единственным замечанием `{ path: "", code: "internal", message: "The record could not be processed because of an internal error." }`; все оставшиеся записи получают статус `not_processed` с пустым `issues`; в отчёте выставляется `aborted: true`. В отчёт не попадают stack trace, текст ошибки БД, SQL, секреты или содержимое файла. Уже обработанные записи остаются в БД.
- Прямой `INSERT` в `claims`/`claim_sources` импортёр не выполняет; единственный путь записи — `createClaim`/`createClaimInTransaction`. Автоповышение `confidence` и вызов `reviewClaim` отсутствуют.

### 5.1. Исправленная гарантия `COMMIT` / отката (fix #2)

`createClaim` (и его транзакционная часть `createClaimInTransaction`, используемая импортёром) читает созданное утверждение с доказательствами (`readClaimDetail`) **до** `COMMIT`, в той же транзакции:

1. `BEGIN`;
2. проверка политики confidence, `INSERT` в `claims`, вставка доказательств в `claim_sources`;
3. `readClaimDetail` — чтение claim и его evidence внутри ещё открытой транзакции;
4. ошибка чтения/валидации → `ROLLBACK` всей транзакции (ни claim, ни evidence, ни строка журнала операции не остаются в БД); запись получает `failed` с безопасным `internal` или доменной ошибкой, ранее обработанные записи сохраняются, отчёт получает `aborted: true` при инфраструктурном сбое;
5. успешное чтение → `COMMIT`; уже прочитанный `ClaimDetail` возвращается вызывающему коду после `COMMIT`, повторного чтения после фиксации нет.

Для импортёра в ту же транзакцию входит `INSERT` строки `claim_import_operation_rows` (статус `success`, `claim_id`), поэтому claim, evidence и журнал операции фиксируются или откатываются атомарно. Ключевой инвариант: **Apply никогда не возвращает `failed` для утверждения, которое фактически уже закоммичено**; успешный `COMMIT` всегда возвращает `success` с действительным `claimId`. Та же схема «readback до `COMMIT`» применена к `addClaimEvidence`. Доменные ошибки (`{ ok: false, error }`) не бросают исключение: транзакция откатывается, запись получает `failed` с кодом и безопасным сообщением; неожиданные ошибки БД не скрываются и не попадают в отчёт (только `internal` без stack trace и секретов).

**Неопределённый результат `COMMIT` (раунд 2).** Если `COMMIT` транзакции записи завершился ошибкой (например, подтверждение потеряно после того, как PostgreSQL уже зафиксировал транзакцию), сервис не считает транзакцию откатившейся:

1. Сначала выполняется попытка закрыть неопределённую транзакцию (`ROLLBACK` после уже выполненного `COMMIT` в PostgreSQL является no-op). Если `ROLLBACK` сам завершился ошибкой, состояние соединения неизвестно — возвращается безопасная повторяемая ошибка `operation_pending` (HTTP `503`), операция остаётся `in_progress`, соединение уничтожается, а не возвращается в пул.
2. Затем фактический результат устанавливается по **durable-журналу** `claim_import_operation_rows` строго по `(operation_id, row_number)` (не по `claim_key`, который не уникален):
   - найдена строка `success` с `claim_id` → запись восстанавливается как `success` с этим `claim_id`, обработка продолжается со следующей записи; claim, evidence и строка журнала уже зафиксированы одной транзакцией;
   - запрос к журналу успешно выполнен и строки нет → транзакция достоверно не зафиксирована, применяется штатная обработка ошибки (`failed` + `internal` для текущей записи, остальные `not_processed`, `aborted: true`, отчёт сохраняется как `aborted`);
   - БД недоступна и результат установить нельзя → терминальный `aborted`-отчёт с выдуманным `failed` **не сохраняется и не возвращается**; операция остаётся `in_progress`, клиент получает `{ ok: false, error: "operation_pending", issues: [{ path: "idempotencyKey", code: "operation_pending", message: ... }] }` (HTTP `503`, без деталей БД и stack trace). Повтор с тем же ключом и дайджестом восстанавливает результат по журналу без повторного создания claim/evidence.
3. Сохранённый отчёт никогда не противоречит зафиксированному состоянию БД: успешная строка журнала всегда даёт `success` в итоговом отчёте, а неопределённый результат не фиксируется как терминальный.

### 5.2. Идемпотентность Apply (fix #3)

Один намеренный Apply — одна операция с ключом идемпотентности:

1. В UI одновременно активна только одна pending-операция Apply: случайный UUID `idempotencyKey` хранится вместе с форматом и SHA-256 дайджестом текста файла до получения терминального результата — итогового отчёта Apply или подтверждённого `409 idempotency_conflict` (см. §8). Пока результат не подтверждён, ключ и дайджест не удаляются и не заменяются; смена файла, формата, Reset, reload, сетевая ошибка, `5xx` и `503 operation_pending` не считаются завершением.
2. Сервер принимает обёртку `{ format, content, idempotencyKey }`; ключ обязан быть UUID (нормализуется в нижний регистр), иначе `400 invalid_body` с замечанием `{ path: "idempotencyKey", code: "invalid_idempotency_key" }` без обращения к БД.
3. Ключ привязан к владельцу (`account_id`) и к дайджесту запроса `request_digest = sha256(format + "\n" + content)` (hex, 64 символа). Уникальность — `(account_id, idempotency_key)`.
4. Операция резервируется строкой в `claim_import_operations` (`status = 'in_progress'`, `report = NULL`). Новый ключ создаёт строку; существующая строка с тем же ключом:
   - другой `request_digest` → `409 idempotency_conflict` с замечанием `{ path: "idempotencyKey", code: "idempotency_conflict" }`, импорт не выполняется;
   - `status = 'completed' | 'aborted'` → возвращается сохранённый в `report` отчёт без повторного импорта;
   - `status = 'in_progress'` → операция возобновляется (см. п. 6).
5. Конкурентные запросы с одним ключом сериализуются сессионной advisory-блокировкой PostgreSQL (`pg_advisory_lock(hashtextextended(operation_id, 0))` на выделенном соединении). Второй запрос ждёт завершения первого, затем перечитывает операцию под блокировкой и возвращает сохранённый отчёт; если процесс упал, соединение закрывается и блокировка снимается автоматически. Два импорта по одному ключу одновременно не выполняются.
6. Возобновление частично выполненной операции: перед обработкой каждой записи читаются уже сохранённые строки `claim_import_operation_rows` (`(operation_id, row_number)` уникальны). Сохранённые строки (`success` с `claim_id`, `failed` с `issues`) переиспользуются как есть и **не переписываются**; `not_processed` в журнал не пишется и пересчитывается заново; ещё не обработанные записи импортируются обычным образом. Потеря HTTP-ответа после успешного завершения и повтор с тем же ключом и дайджестом возвращают тот же отчёт (те же `claimId`) и не увеличивают число claims. Состояние операции и журнал строк хранятся в PostgreSQL и переживают перезагрузку страницы и перезапуск процесса.
7. После обработки всех записей операция закрывается (`status = 'completed'`, `report = jsonb`). При инфраструктурном сбое сохраняется безопасный `aborted`-отчёт (`status = 'aborted'`), кроме случая неопределённого `COMMIT`, когда БД недоступна для сверки по журналу: тогда операция остаётся `in_progress`, клиент получает повторяемую ошибку `operation_pending` (HTTP `503`), а повтор с тем же ключом восстанавливает результат по `claim_import_operation_rows` (см. §5.1). Ошибка обновления итогового статуса не скрывает уже сохранённые строки: повтор пересоберёт тот же отчёт из `claim_import_operation_rows` и завершит операцию. `claim_key` не уникален; уникальность относится только к паре `(account_id, idempotency_key)` и `(operation_id, row_number)`.
8. Новый намеренный импорт того же файла после завершения операции получает новый ключ и является отдельной операцией (создаёт новые claims). Другой владелец с тем же ключом — отдельная операция.
9. Гарантии `createClaim`, `claim_sources`, `claim_history` и `audit_log` не ослаблены: импорт по-прежнему создаёт только `claims`/`claim_sources` в статусе `unconfirmed` через общий путь записи, не вызывает `reviewClaim`, не пишет в `claim_history`/`audit_log` и не меняет источники.

### 5.3. Схема БД и миграция `0021_claim_import_operations`

Аддитивная миграция `packages/db/drizzle/0021_claim_import_operations.sql` (down-SQL — `packages/db/drizzle/down/0021_claim_import_operations.down.sql`, удаляет таблицы в обратном порядке) добавляет две таблицы; миграции `0000–0020` не изменялись:

- `claim_import_operations`: `id uuid PK DEFAULT uuidv7()`, `account_id uuid NOT NULL FK → accounts(id) ON DELETE CASCADE`, `idempotency_key uuid NOT NULL`, `request_digest text NOT NULL`, `format text NOT NULL`, `status text NOT NULL DEFAULT 'in_progress'`, `report jsonb`, `created_at`/`updated_at timestamptz NOT NULL DEFAULT now()`, `completed_at timestamptz`; уникальный индекс `claim_import_operations_account_key_uq (account_id, idempotency_key)`, индекс `claim_import_operations_account_created_idx (account_id, created_at DESC NULLS LAST)`; CHECK `status in ('in_progress','completed','aborted')`, `format in ('json','yaml')`, `length(request_digest) = 64`, `(status = 'in_progress' AND report IS NULL) OR (status <> 'in_progress' AND report IS NOT NULL)`.
- `claim_import_operation_rows`: `id uuid PK DEFAULT uuidv7()`, `operation_id uuid NOT NULL FK → claim_import_operations(id) ON DELETE CASCADE`, `row_number integer NOT NULL`, `claim_key text`, `status text NOT NULL`, `claim_id uuid FK → claims(id) ON DELETE SET NULL`, `issues jsonb NOT NULL DEFAULT '[]'::jsonb`, `created_at timestamptz NOT NULL DEFAULT now()`; уникальный индекс `claim_import_operation_rows_operation_row_uq (operation_id, row_number)`, индекс `claim_import_operation_rows_claim_idx (claim_id)`; CHECK `row_number >= 1`, `status in ('success','failed','not_processed')`, `status <> 'success' OR claim_id IS NOT NULL`.

Счётчики БД после миграции: **70 таблиц**, **22 миграции** (`0000`…`0021`). Drizzle-схема — `packages/db/src/schema/imports.ts`, журнал и снапшот `0021_snapshot.json` обновлены; drift-проверка чистая; откат, повторное применение и ограничения проверяются DB-тестами.

## 6. Контракт отчёта

```ts
interface ClaimImportReport {
  mode: "preview" | "apply";
  total: number;
  succeeded: number;
  failed: number;
  notProcessed: number;
  aborted: boolean;
  rows: Array<{
    rowNumber: number; // с 1
    claimKey: string | null;
    status: "success" | "failed" | "not_processed";
    claimId: string | null; // UUID созданного claim при apply-успехе, иначе null
    issues: Array<{ path: string; code: string; message: string }>;
  }>;
}
```

Инварианты: `total = succeeded + failed + notProcessed = rows.length`; `rows[i].rowNumber = i + 1`; у `success` — `issues: []` и `claimId` (UUID при `apply`, `null` при `preview`); у `failed` — непустой `issues`; у `not_processed` — `issues: []`, `claimId: null`. `message` — безопасное сообщение (стабильный английский текст или сообщение доменной валидации), без содержимого файла, секретов, credentials, stack trace и сырых ошибок БД. Перед очисткой pending-клиент дополнительно проверяет безопасные целые totals, совпадение totals с фактическими строками и статусами, последовательную нумерацию строк, тип каждого поля и issue, UUID у каждого успешного Apply-claim, а также согласованность `claimId` и `issues` для каждого статуса. Повреждённый или противоречивый HTTP 2xx-отчёт не считается терминальным: исходный UUID сохраняется для безопасного повтора.

### 6.1. Пример отчёта Apply (синтетический)

```json
{
  "mode": "apply",
  "total": 3,
  "succeeded": 1,
  "failed": 2,
  "notProcessed": 0,
  "aborted": false,
  "rows": [
    {
      "rowNumber": 1,
      "claimKey": "example.item.vendor_price",
      "status": "success",
      "claimId": "0199f0a0-0000-7000-8000-000000000901",
      "issues": []
    },
    {
      "rowNumber": 2,
      "claimKey": "example.bad.source",
      "status": "failed",
      "claimId": null,
      "issues": [
        {
          "path": "evidence[0].sourceId",
          "code": "source_not_found",
          "message": "Source does not exist."
        }
      ]
    },
    {
      "rowNumber": 3,
      "claimKey": "example.bad.confidence",
      "status": "failed",
      "claimId": null,
      "issues": [
        {
          "path": "confidence",
          "code": "confidence_review_required",
          "message": "confidence \"verified_official\" cannot be set when creating a claim; new claims are created as \"unconfirmed\" and confidence is assigned only through the administrative review process (T-203)."
        }
      ]
    }
  ]
}
```

### 6.2. Коды замечаний

Файловые (HTTP `400 invalid_file` или `413` для превышения размера):

| Код                          | Где             | Смысл                                                                                                                                     |
| ---------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_file`               | парсер / корень | Синтаксическая ошибка JSON/YAML, неверный корень, `records` не массив.                                                                    |
| `file_too_large`             | парсер / API    | Файл больше 256 КиБ (HTTP `413`).                                                                                                         |
| `empty_file`                 | парсер          | Пустой файл.                                                                                                                              |
| `multiple_documents`         | YAML            | Несколько документов в одном файле.                                                                                                       |
| `duplicate_key`              | YAML            | Дублирующийся ключ маппинга.                                                                                                              |
| `unsupported_yaml_tag`       | YAML            | Пользовательский тег.                                                                                                                     |
| `file_too_complex`           | YAML            | Избыточная вложенность/разворачивание алиасов.                                                                                            |
| `unsupported_schema_version` | корень          | `schemaVersion` отсутствует или не равен 1.                                                                                               |
| `invalid_kind`               | корень          | `kind` отсутствует или не равен `"claims"`.                                                                                               |
| `too_many_records`           | корень          | Больше 500 записей.                                                                                                                       |
| `unknown_field`              | корень / запись | Неизвестное поле.                                                                                                                         |
| `immutable_field`            | корень / запись | Служебное поле сервера.                                                                                                                   |
| `invalid_idempotency_key`    | обёртка Apply   | `idempotencyKey` отсутствует или не UUID (HTTP `400 invalid_body`).                                                                       |
| `idempotency_conflict`       | обёртка Apply   | Ключ уже использован с другим `request_digest` (HTTP `409`).                                                                              |
| `operation_pending`          | обёртка Apply   | Результат `COMMIT` записи не подтверждён, БД недоступна для сверки; операция остаётся `in_progress` (HTTP `503`, повтор с тем же ключом). |

Записные (в `rows[i].issues`, с `rowNumber` и `path`):

| Код                                                                                                                                                                 | Путь (пример)                                  | Смысл                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `invalid_record`                                                                                                                                                    | `""`                                           | Запись не является объектом.                                                                 |
| `evidence_required`                                                                                                                                                 | `evidence`                                     | Нет доказательств или массив пуст.                                                           |
| `evidence_limit_exceeded`                                                                                                                                           | `evidence`                                     | Больше 20 доказательств.                                                                     |
| `invalid_value`                                                                                                                                                     | `value`                                        | Значение не JSON-совместимо.                                                                 |
| `subject_field_not_allowed`                                                                                                                                         | `item_revision_id`                             | Полиморфная колонка вместо `subject`.                                                        |
| `invalid_claim_key`, `invalid_subject`, `invalid_subject_type`, `invalid_subject_revision_id`, `invalid_confidence`, `invalid_notes`                                | `claimKey`, `subject.*`, `confidence`, `notes` | Нарушены правила T-202.                                                                      |
| `invalid_evidence`, `invalid_source_id`, `invalid_snapshot_id`, `invalid_evidence_url`, `invalid_manual_url`, `invalid_quote`, `invalid_locator`, `invalid_seen_at` | `evidence[j].*`                                | Нарушены правила доказательства T-202.                                                       |
| `confidence_review_required`                                                                                                                                        | `confidence`                                   | Попытка задать статус выше `unconfirmed`.                                                    |
| `manual_observation_description_required`                                                                                                                           | `evidence[j]` / `evidence[j].quote`            | Для `manual_owner_observation` нет ни `quote`, ни `locator`.                                 |
| `source_not_found`                                                                                                                                                  | `evidence[j].sourceId`                         | Источник не существует.                                                                      |
| `snapshot_not_found`                                                                                                                                                | `evidence[j].snapshotId`                       | Снапшот не существует.                                                                       |
| `snapshot_source_mismatch`                                                                                                                                          | `evidence[j].snapshotId`                       | Снапшот принадлежит другому источнику.                                                       |
| `subject_not_found`                                                                                                                                                 | `subject.revisionId`                           | Ревизия субъекта не существует.                                                              |
| `manual_source_url_mismatch`                                                                                                                                        | `evidence[j].url`                              | URL для `manual_owner_observation` не равен `manual://owner-observation`.                    |
| `manual_url_requires_manual_source`                                                                                                                                 | `evidence[j].url`                              | `manual:`-URL у не-ручного источника.                                                        |
| `internal`                                                                                                                                                          | `""`                                           | Внутренняя ошибка обработки записи; обработка остановлена, остальные записи `not_processed`. |

## 7. API

Оба маршрута приватные, только для владельца (сессия + CSRF), ответы всегда с `Cache-Control: no-store`:

- `POST /api/imports/claims/preview`
- `POST /api/imports/claims/apply`

Тело запроса — JSON-объект:

- Preview: `{ "format": "json" | "yaml", "content": "<текст файла>" }`;
- Apply: `{ "format": "json" | "yaml", "content": "<текст файла>", "idempotencyKey": "<uuid>" }`.

CSRF-токен передаётся заголовком `x-csrf-token` или полем `csrfToken` в теле. Неизвестные поля обёртки отклоняются (`unknown_field`). Для Apply `idempotencyKey` обязателен, принимается в любом регистре UUID и нормализуется в нижний регистр; отсутствие/невалидный формат — `400 invalid_body` с замечанием `invalid_idempotency_key` до любых обращений к БД. Preview ключ идемпотентности не принимает (`unknown_field`).

**Ограничение размера тела (потоковое чтение, fix #1).** `readImportsJsonObjectBody` читает `request.body` через `ReadableStreamDefaultReader` и считает фактические полученные байты (`Uint8Array.byteLength`), а не длину строки. Как только суммарное количество байтов превышает `IMPORTS_MAX_BODY_BYTES` (`3 × 256 КиБ`), чтение немедленно отменяется (`reader.cancel()`), лишние чанки не запрашиваются, и возвращается `413 payload_too_large` с `Cache-Control: no-store`; тело не буферизуется и не декодируется целиком до проверки лимита, поэтому chunked-запрос без `Content-Length` не может заставить сервер принять больше лимита. Заголовок `Content-Length` используется только как ранняя оптимизация (при превышении — сразу `413` без чтения потока). Только после завершения ограниченного чтения тело декодируется как строгий UTF-8 (`TextDecoder("utf-8", { fatal: true })`) и разбирается как JSON; пустое тело, ошибка чтения потока, невалидный UTF-8/JSON и не-объект дают `400 invalid_body` с `Cache-Control: no-store` (сообщения: «Request body must be valid JSON.», «Request body could not be read.», «Request body must be valid UTF-8 JSON.», «Request body must be a JSON object.»). CSRF-механизм не изменён.

| Статус | Тело                                                   | Когда                                                                                                                                                                                                                           |
| ------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401`  | `{ "error": "unauthorized" }`                          | Нет/невалидна сессия владельца.                                                                                                                                                                                                 |
| `403`  | `{ "error": "csrf" }`                                  | Отсутствует/неверен CSRF-токен или Origin.                                                                                                                                                                                      |
| `400`  | `{ "error": "invalid_body", "issues": [...] }`         | Тело не JSON-объект, неверные `format`/`content`/`idempotencyKey`, лишние поля обёртки.                                                                                                                                         |
| `413`  | `{ "error": "payload_too_large" }`                     | Фактически получено больше `3 × 256 КиБ` (или заявлено в `Content-Length`).                                                                                                                                                     |
| `413`  | `{ "error": "file_too_large", "issues": [...] }`       | Текст файла больше 256 КиБ.                                                                                                                                                                                                     |
| `400`  | `{ "error": "invalid_file", "issues": [...] }`         | Ошибка разбора/корня/версии/`kind`/`records`.                                                                                                                                                                                   |
| `409`  | `{ "error": "idempotency_conflict", "issues": [...] }` | Apply: `idempotencyKey` уже использован с другим `request_digest`; импорт не выполнялся.                                                                                                                                        |
| `503`  | `{ "error": "operation_pending", "issues": [...] }`    | Apply: результат `COMMIT` записи не подтверждён, БД недоступна для сверки по журналу; операция остаётся `in_progress`, безопасный повтор с тем же ключом и дайджестом восстанавливает результат (без деталей БД и stack trace). |
| `200`  | `ClaimImportReport`                                    | Успешный Preview или Apply (включая отчёт с ошибками записей и повтор сохранённого отчёта).                                                                                                                                     |
| `500`  | `{ "error": "internal" }`                              | Непредвиденная ошибка маршрута; без деталей и stack trace.                                                                                                                                                                      |

## 8. UI `/imports`

Owner-only страница `/imports` (ссылка с главной — «Открыть импорт утверждений»):

1. выбор файла JSON/YAML (`.json`, `.yaml`, `.yml`; формат определяется по расширению и может быть изменён вручную, пока нет неподтверждённой pending-операции — см. ниже);
2. клиентская проверка размера (256 КиБ) и пустого файла;
3. кнопка «Preview — проверить файл»;
4. итоги и результаты проверки по строкам (таблица);
5. отдельный список ошибок с номером строки, полем, кодом и понятным описанием;
6. кнопка «Применить импорт» активна только при наличии валидных записей после Preview;
7. перед Apply — явное подтверждение владельца (`window.confirm` с числом валидных и ошибочных записей);
8. повторная отправка блокируется на время выполнения запроса;
9. после Apply — итоговый отчёт; для успешных записей доступна ссылка «Открыть утверждение» (`/claims/<id>`).

**Ключ идемпотентности и одна активная pending-операция в UI (`apps/web/lib/imports/idempotency.ts`, `apps/web/lib/imports/apply-flow.ts`, `apps/web/app/imports/import-client.tsx`).** В `sessionStorage` (`stalcraft.imports.pendingApplyOperation.v1`) хранится не более одной активной операции Apply строго в виде JSON `{ "idempotencyKey": UUID, "format": "json" | "yaml", "contentDigest": sha256(format + "\n" + content) }`; содержимое файла в `sessionStorage` не сохраняется. Перед каждым Apply клиент вычисляет SHA-256 дайджест `format + "\n" + content` (та же формула, что на сервере) и получает ключ через fail-closed резолвер: если `sessionStorage` недоступен, `getItem`/`setItem` выбрасывает исключение, запись не подтверждается обратным чтением или сохранённое значение повреждено (невалидный JSON, не ровно три поля, не UUID, неизвестный формат, неверный дайджест), ключ не выдаётся и запрос Apply **не отправляется** — владелец видит понятную ошибку, а подсказка формы не обещает защиту после перезагрузки. Повреждённая запись не удаляется и не перезаписывается автоматически: Apply заблокирован, состояние сервера не угадывается, владельцу показывается отдельная ошибка. In-memory состояние вкладки (`useState`) помогает повтору в этой же вкладке и восстановлению после вытеснения записи, но не заменяет `sessionStorage`: кандидат всё равно записывается и проверяется обратным чтением перед отправкой; при наличии повреждённой записи в хранилище in-memory состояние её не перекрывает.

При инициализации и после перезагрузки страницы сохранённая запись читается read-only и строго проверяется (структура из ровно трёх полей, UUID, формат, 64 hex-символа дайджеста). Валидная pending-операция блокирует новый Apply, смену файла/формата и Reset до получения терминального результата; новый UUID при несовпадении не генерируется. Терминальными результатами считаются только HTTP `2xx` со структурно валидным итоговым отчётом Apply (`mode === "apply"`) или HTTP `409` с точным телом `{ "error": "idempotency_conflict" }`; Preview-подобный отчёт (`mode === "preview"`), неполный/невалидный JSON в `2xx`, `409` с другим `error` или пустым/невалидным телом, сетевая ошибка, потерянный ответ, `5xx`, `503 operation_pending`, `401`, reload, смена файла/формата и Reset завершением не являются:

- HTTP `2xx` с Preview-отчётом (`mode === "preview"`) или неполным/невалидным JSON, а также HTTP `409` с другим `error` (например, `internal`) или пустым/невалидным телом — безопасная нетерминальная ошибка: `sessionStorage` не изменяется, `clearPendingImportOperation` не вызывается, ключ, формат, дайджест и UUID сохраняются, повтор использует прежний UUID;
- сетевая ошибка, потерянный ответ или `5xx` (включая `503 operation_pending`) — ключ, формат и дайджест сохраняются; повторная отправка того же файла и формата (в том числе после перезагрузки страницы при доступном `sessionStorage`) использует тот же UUID, и сервер возвращает сохранённый отчёт без дубликатов;
- смена файла при pending — вычисляется SHA-256 дайджест выбранного файла; при совпадении формата и дайджеста операция и её UUID восстанавливаются (после reload это позволяет снова выбрать исходный файл A); при другом расширении/формате или другом дайджесте выбор отклоняется без записи в хранилище, без изменения ключа, формата и дайджеста, а владелец возвращается к выбору исходного файла;
- смена формата при pending запрещена: показывается пояснение, новый ключ не создаётся, сохранённая запись не перезаписывается;
- Preview остаётся read-only (dry-run), не изменяет `sessionStorage` и pending-операцию; при pending Preview с другим форматом или дайджестом отклоняется до запроса, чтобы не обойти блокировку;
- кнопка «Сбросить» при pending, повреждённой или недоступной записи отклоняется с пояснением, что предыдущий импорт не подтверждён сервером и сохранённый ключ не удалён; pending-состояние не сбрасывается. После терминального результата Reset снова работает как обычно: очищает хранилище (с подтверждением чтением) и сбрасывает форму;
- HTTP `2xx` со структурно валидным итоговым отчётом Apply (`mode === "apply"`, все обязательные поля отчёта и `rows` — массив) или HTTP `409` с точным `error === "idempotency_conflict"` закрывают операцию (запись удаляется из `sessionStorage` с проверкой чтением), и новый намеренный импорт того же файла получает новый UUID и является отдельной операцией; если очистка хранилища не подтверждена, следующий Apply принудительно создаёт новый UUID и перезаписывает старое значение только после подтверждённой записи (при ошибке записи запрос не отправляется).

Файл обрабатывается в памяти; публичного хранилища и внешних сервисов нет. Оформление, ошибки и приватный доступ соответствуют остальным страницам приложения (`/sources`, `/claims`).

## 9. Безопасность и инварианты

- `manual_owner_observation` никогда не опрашивается; импортёр не делает HTTP-запросов к игровым источникам.
- Импорт не создаёт и не изменяет источники/снапшоты, не активирует неактивные источники, не объявляет источник официальным по URL/tier/имени/полям файла.
- T-206 остаётся `in_progress`; импорт не является верификацией источников.
- Импортированные утверждения всегда `unconfirmed`; `verified_at`/`verified_by` не задаются; `reviewClaim` не вызывается; автоматической публикации нет.
- `claim_sources`, `claim_history`, `audit_log` остаются append-only; миграции `0008`, `0009`, `0019`, `0020` не ослаблены и не изменены; `0000–0020` не изменялись, добавлена только аддитивная миграция `0021_claim_import_operations` с down-SQL (две таблицы идемпотентности Apply, см. §5.3).
- `claim_key` не уникален; уникальность относится только к `(account_id, idempotency_key)` операций импорта и `(operation_id, row_number)` строк журнала операции.
- В `claim_import_operations`/`claim_import_operation_rows` не хранятся текст файла, значения записей или секреты: только владелец, ключ, дайджест, формат, статус, безопасный отчёт и ссылки на claims.
- В `sessionStorage` хранится только UUID, формат и SHA-256 дайджест одной активной pending-операции; содержимое файла туда не записывается; повреждённая запись не удаляется и не перезаписывается автоматически.
- Все тестовые данные — синтетические фикстуры, явно помеченные как тестовые.

## 10. Тесты

- Unit (`packages/core/tests/unit/imports.test.ts`): валидные JSON/YAML, пустой файл, невалидные JSON/YAML, дубли YAML-ключей, несколько YAML-документов, неподдерживаемая версия, неверный корень, неизвестные и системные поля, неверные UUID/тип субъекта/confidence, пустые доказательства, превышение лимитов, ошибочная запись среди валидных, корректные `rowNumber`/`path`, безопасные сообщения; обёртка Apply с `idempotencyKey` (валидный/невалидный ключ, неизвестные поля, нормализация регистра), `isClaimImportIdempotencyKey`, детерминированный SHA-256 дайджест `format + "\n" + content`.
- Integration PostgreSQL 18 (`packages/core/tests/integration/imports.test.ts`, 20 тестов): Preview ничего не пишет; одиночный и множественный успех; отсутствующий источник/ревизия; снапшот чужого источника; ошибка внутри записи без частичной записи доказательств; продолжение после ошибочной записи; все валидные записи сохранены; все импортированные claims — `unconfirmed`; прямой обход сервиса невозможен; правила `manual_owner_observation`; append-only и триггеры; безопасная остановка при инфраструктурной ошибке; файловые ошибки; регрессия readback до `COMMIT` (искусственная ошибка чтения после `INSERT` claim/evidence — транзакция откатывается, claim/evidence не остаются, Apply возвращает `failed` + `aborted` с безопасной ошибкой, ранее обработанные claims сохраняются, успешный `COMMIT` возвращает `success` с действительным `claimId`, повтор возвращает сохранённый отчёт); идемпотентность Apply (первый Apply создаёт записи; повтор с тем же ключом и дайджестом возвращает тот же отчёт без роста claims; другой дайджест → `idempotency_conflict`; два конкурентных Apply с одним ключом не создают дубли; привязка ключа к владельцу; невалидный ключ; возобновление частично завершённой операции: строка 1 переиспользуется, статус `in_progress` сохраняется без переписывания сохранённых строк); **потерянный ACK `COMMIT`** (обёртка выполняет реальный `COMMIT`, затем бросает ошибку: claim и evidence существуют, в журнале одна строка `success` с правильным `claim_id`, в отчёте нет `failed`, повтор с тем же ключом возвращает тот же результат без второго claim/evidence); **неопределённый `COMMIT` при недоступной БД** (после реального `COMMIT` и потери ACK все последующие запросы соединения падают: возвращается безопасная ошибка `operation_pending`, операция остаётся `in_progress` с `report = NULL`, ложный `aborted`-отчёт не сохраняется, повтор восстанавливает `success` по журналу); **ошибка `COMMIT` до фиксации** (транзакция откатывается, отчёт `aborted` с `internal` сохраняется как `aborted`, claim и строк журнала нет).
- Web/API (`apps/web/tests/unit/imports-api.test.ts`, `imports-idempotency.test.ts`, `imports-apply-flow.test.ts`, `imports-format.test.ts`, `apps/web/tests/integration/imports-http.test.ts`): 401 без сессии, CSRF на POST, 400, 413, 200 Preview/Apply, отсутствие stack trace/секретов, `Cache-Control: no-store`; потоковое чтение тела (запрос без `Content-Length`, превышение лимита в потоке с немедленной отменой reader и без чтения лишних чанков, точная граница лимита, подсчёт UTF-8 байтов, ошибка чтения потока, пустое тело, невалидный UTF-8, `Content-Length` как ранняя проверка); HTTP-идемпотентность (обёртка с `idempotencyKey`, повтор того же ключа/дайджеста, 409 при другом дайджесте, конкурентные запросы, chunked-запрос без `Content-Length`, возобновление `in_progress` без дубликатов); клиентские хелперы ключа (`imports-idempotency.test.ts` — 12: совпадение дайджеста с сервером, переиспользование ключа, строгая проверка записи из ровно трёх полей UUID/формат/дайджест, повреждённое хранилище не перезаписывается и не удаляется, закрытие операции, **fail-closed при `storage === null`, исключении `getItem`/`setItem`/`removeItem`, молчаливой потере записи и неподтверждённой записи обратным чтением, in-memory fallback с повторной записью в хранилище, принудительно новый ключ `forceNew` после неудавшейся очистки**); поток Apply (`imports-apply-flow.test.ts` — 16: `runImportApplyFlow`: запрос **не отправляется** при недоступном или повреждённом хранилище, конфликт с pending при другом файле, повтор после сетевой ошибки, `500`, `503 operation_pending` и после перезагрузки использует прежний UUID, подтверждённые терминальные `200` Apply и `409 idempotency_conflict` закрывают операцию и новый намеренный импорт получает новый UUID, принудительно новый UUID после неудавшейся очистки; раунд 4 — сценарии A–E: HTTP `2xx` с Preview-отчётом (`mode === "preview"`), `409` с другим `error` (`internal`) и `409` с пустым/невалидным JSON не очищают pending, не вызывают `clearPendingImportOperation`, сохраняют UUID/формат/дайджест и повторяют с прежним UUID; `409` с точным `error: "idempotency_conflict"` и `2xx` с валидным отчётом `mode: "apply"` очищают операцию, а следующий намеренный Apply получает новый UUID); web unit всего 84 (+11; из них +5 в раунде 4).
- E2E (`apps/web/e2e/imports.spec.ts`, 11 сценариев): владелец открывает `/imports`, загружает валидный JSON, Preview, Apply, видит количество успешных; смешанный файл — отчёт по строкам; ошибка одной записи не блокирует другие; неавторизованный пользователь отклонён; потерянный ответ Apply сохраняет ключ идемпотентности после перезагрузки страницы, повтор не создаёт дубликат claim; сетевая ошибка сохраняет pending (сырая запись содержит только `idempotencyKey`/`format`/`contentDigest`, без текста файла), Reset отклоняется и не очищает ключ/Preview, повтор с прежним UUID не создаёт дубликат; `503 operation_pending` фиксирует формат, смена формата и выбор другого файла отклоняются без перезаписи ключа A, возврат к файлу A проходит Preview без изменения записи и повторяет импорт с прежним UUID; после reload YAML pending обнаружен, чужой файл отклонён, выбор исходного файла A восстанавливает UUID и импорт без дубликатов; после финального отчёта pending очищен, Reset работает, новый намеренный импорт того же файла получает новый UUID; повреждённая запись блокирует Apply, показывает ошибку и не удаляется/не заменяется. Всего E2E 27; фикстуры синтетические.


## EXBO item database (T-206)

The EXBO item dataset is handled separately from claims import. Its source registry record remains protected and inactive. Use `/items` for the owner-only Preview; after reviewing the pinned commit, archive checksum, validation issues and sample rows, use the separate explicit Apply action. The generic `/sources` registry cannot activate or change this source. Migration `0025` additionally rejects those changes at PostgreSQL level. The Apply job stores item icons under content-addressed S3 keys and creates item revisions only as `unconfirmed`, retaining full upstream JSON/provenance. It does not create claims, run scheduled source monitoring or raise confidence.
