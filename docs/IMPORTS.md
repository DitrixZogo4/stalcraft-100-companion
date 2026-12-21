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
- не использует общую транзакцию на весь файл: каждая валидная запись создаётся отдельным вызовом `createClaim` (одна транзакция на запись).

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

Лимиты длины полей сохраняются из T-202: `claimKey` 2–100, `notes` ≤ 2000, `value` ≤ 8192 символов JSON, `url` ≤ 2048, `quote` ≤ 4000, `locator` ≤ 1000. Лимит HTTP-запроса к API импорта (`IMPORTS_MAX_BODY_BYTES = 3 × 256 КиБ`) учитывает JSON-обёртку `{ format, content }` и экранирование.

## 5. Preview и Apply

Оба режима заново разбирают и валидируют файл на сервере.

- **Preview (dry-run)** — `previewClaimsImport` / `POST /api/imports/claims/preview`: разбор, валидация документа и каждой записи, read-only проверки ссылок в БД (существование источников, снапшотов, принадлежность снапшота источнику, существование ревизии субъекта, правила `manual_owner_observation`). В БД **ничего не пишется**, `createClaim` не вызывается. В отчёте валидные записи имеют статус `success` и `claimId: null`.
- **Apply** — `applyClaimsImport` / `POST /api/imports/claims/apply`: повторный разбор и валидация, затем каждая валидная запись независимо создаётся через `createClaim` (одна транзакция на запись). Доменные ошибки (`source_not_found`, `snapshot_not_found`, `snapshot_source_mismatch`, `subject_not_found`, `manual_source_url_mismatch`, `manual_url_requires_manual_source`, `manual_observation_description_required`, `confidence_review_required` и др.) отображаются в ошибки конкретной записи; ранее импортированные записи не откатываются.
- **Неожиданная инфраструктурная ошибка** (сбой БД/соединения): обработка безопасно останавливается. Запись, на которой произошёл сбой, получает статус `failed` с единственным замечанием `{ path: "", code: "internal", message: "The record could not be processed because of an internal error." }`; все оставшиеся записи получают статус `not_processed` с пустым `issues`; в отчёте выставляется `aborted: true`. В отчёт не попадают stack trace, текст ошибки БД, SQL, секреты или содержимое файла. Уже обработанные записи остаются в БД.
- Прямой `INSERT` в `claims`/`claim_sources` импортёр не выполняет; единственный путь записи — `createClaim`. Автоповышение `confidence` и вызов `reviewClaim` отсутствуют.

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

Инварианты: `total = succeeded + failed + notProcessed = rows.length`; `rows[i].rowNumber = i + 1`; у `success` — `issues: []` и `claimId` (UUID при `apply`, `null` при `preview`); у `failed` — непустой `issues`; у `not_processed` — `issues: []`, `claimId: null`. `message` — безопасное сообщение (стабильный английский текст или сообщение доменной валидации), без содержимого файла, секретов, credentials, stack trace и сырых ошибок БД.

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

| Код                          | Где             | Смысл                                                                  |
| ---------------------------- | --------------- | ---------------------------------------------------------------------- |
| `invalid_file`               | парсер / корень | Синтаксическая ошибка JSON/YAML, неверный корень, `records` не массив. |
| `file_too_large`             | парсер / API    | Файл больше 256 КиБ (HTTP `413`).                                      |
| `empty_file`                 | парсер          | Пустой файл.                                                           |
| `multiple_documents`         | YAML            | Несколько документов в одном файле.                                    |
| `duplicate_key`              | YAML            | Дублирующийся ключ маппинга.                                           |
| `unsupported_yaml_tag`       | YAML            | Пользовательский тег.                                                  |
| `file_too_complex`           | YAML            | Избыточная вложенность/разворачивание алиасов.                         |
| `unsupported_schema_version` | корень          | `schemaVersion` отсутствует или не равен 1.                            |
| `invalid_kind`               | корень          | `kind` отсутствует или не равен `"claims"`.                            |
| `too_many_records`           | корень          | Больше 500 записей.                                                    |
| `unknown_field`              | корень / запись | Неизвестное поле.                                                      |
| `immutable_field`            | корень / запись | Служебное поле сервера.                                                |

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

Тело запроса — JSON-объект `{ "format": "json" | "yaml", "content": "<текст файла>" }`; CSRF-токен передаётся заголовком `x-csrf-token` или полем `csrfToken` в теле. Неизвестные поля обёртки отклоняются (`unknown_field`).

| Статус | Тело                                             | Когда                                                                  |
| ------ | ------------------------------------------------ | ---------------------------------------------------------------------- |
| `401`  | `{ "error": "unauthorized" }`                    | Нет/невалидна сессия владельца.                                        |
| `403`  | `{ "error": "csrf" }`                            | Отсутствует/неверен CSRF-токен или Origin.                             |
| `400`  | `{ "error": "invalid_body", "issues": [...] }`   | Тело не JSON-объект, неверные `format`/`content`, лишние поля обёртки. |
| `413`  | `{ "error": "payload_too_large" }`               | Размер HTTP-тела больше `3 × 256 КиБ`.                                 |
| `413`  | `{ "error": "file_too_large", "issues": [...] }` | Текст файла больше 256 КиБ.                                            |
| `400`  | `{ "error": "invalid_file", "issues": [...] }`   | Ошибка разбора/корня/версии/`kind`/`records`.                          |
| `200`  | `ClaimImportReport`                              | Успешный Preview или Apply (включая отчёт с ошибками записей).         |
| `500`  | `{ "error": "internal" }`                        | Непредвиденная ошибка маршрута; без деталей и stack trace.             |

## 8. UI `/imports`

Owner-only страница `/imports` (ссылка с главной — «Открыть импорт утверждений»):

1. выбор файла JSON/YAML (`.json`, `.yaml`, `.yml`; формат определяется по расширению и может быть изменён вручную);
2. клиентская проверка размера (256 КиБ) и пустого файла;
3. кнопка «Preview — проверить файл»;
4. итоги и результаты проверки по строкам (таблица);
5. отдельный список ошибок с номером строки, полем, кодом и понятным описанием;
6. кнопка «Применить импорт» активна только при наличии валидных записей после Preview;
7. перед Apply — явное подтверждение владельца (`window.confirm` с числом валидных и ошибочных записей);
8. повторная отправка блокируется на время выполнения запроса;
9. после Apply — итоговый отчёт; для успешных записей доступна ссылка «Открыть утверждение» (`/claims/<id>`).

Файл обрабатывается в памяти; публичного хранилища и внешних сервисов нет. Оформление, ошибки и приватный доступ соответствуют остальным страницам приложения (`/sources`, `/claims`).

## 9. Безопасность и инварианты

- `manual_owner_observation` никогда не опрашивается; импортёр не делает HTTP-запросов к игровым источникам.
- Импорт не создаёт и не изменяет источники/снапшоты, не активирует неактивные источники, не объявляет источник официальным по URL/tier/имени/полям файла.
- T-206 остаётся `todo`; импорт не является верификацией источников.
- Импортированные утверждения всегда `unconfirmed`; `verified_at`/`verified_by` не задаются; `reviewClaim` не вызывается; автоматической публикации нет.
- `claim_sources`, `claim_history`, `audit_log` остаются append-only; миграции `0008`, `0009`, `0019`, `0020` не ослаблены и не изменены; новых миграций T-204 не добавляет.
- Все тестовые данные — синтетические фикстуры, явно помеченные как тестовые.

## 10. Тесты

- Unit (`packages/core/tests/unit/imports.test.ts`): валидные JSON/YAML, пустой файл, невалидные JSON/YAML, дубли YAML-ключей, несколько YAML-документов, неподдерживаемая версия, неверный корень, неизвестные и системные поля, неверные UUID/тип субъекта/confidence, пустые доказательства, превышение лимитов, ошибочная запись среди валидных, корректные `rowNumber`/`path`, безопасные сообщения.
- Integration PostgreSQL 18 (`packages/core/tests/integration/imports.test.ts`): Preview ничего не пишет; одиночный и множественный успех; отсутствующий источник/ревизия; снапшот чужого источника; ошибка внутри записи без частичной записи доказательств; продолжение после ошибочной записи; все валидные записи сохранены; все импортированные claims — `unconfirmed`; прямой обход сервиса невозможен; правила `manual_owner_observation`; append-only и триггеры; безопасная остановка при инфраструктурной ошибке; файловые ошибки.
- Web/API (`apps/web/tests/unit/imports-*.test.ts`, `apps/web/tests/integration/imports-http.test.ts`): 401 без сессии, CSRF на POST, 400, 413, 200 Preview/Apply, отсутствие stack trace/секретов, `Cache-Control: no-store`.
- E2E (`apps/web/e2e/imports.spec.ts`): владелец открывает `/imports`, загружает валидный JSON, Preview, Apply, видит количество успешных; смешанный файл — отчёт по строкам; ошибка одной записи не блокирует другие; неавторизованный пользователь отклонён.
