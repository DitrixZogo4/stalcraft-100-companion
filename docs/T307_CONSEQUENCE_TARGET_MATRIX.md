# T-307 — матрица `consequence_type` ↔ целевая ревизия: исследование и decision memo

**Статус:** `PROPOSED — OWNER/ARCHITECT DECISION REQUIRED`

**Ветка:** `docs/t307-consequence-target-matrix-investigation` (Draft PR против
`main`, не merge).

**База:** `main` `d3922f51d262af8c3a24c662dcdf9e5b4a0758a4`.

**Область:** только доказательное исследование и перечень решений владельца/архитектора.
Этот документ не является утверждённой матрицей, миграцией или разрешением на изменение
CHECK/схемы/API/runtime-валидации. T-307 остаётся `todo`; ADR-0033 не изменяется.

## 1. Назначение T-307

Зафиксировать, что известно из проекта о соответствии `choice_consequence_revisions.consequence_type`
целевой ревизии (`target_quest_revision_id`, `target_step_revision_id`,
`target_item_revision_id`) или отсутствию цели, и получить минимальный набор решений
владельца/архитектора до введения строгого CHECK и integration-тестов.

## 2. Проверенные источники

- `docs/DATA_MODEL.md` §5 (строки 277–360), включая §5.1 (286–299) и описание
  `choice_consequences` / `choice_consequence_revisions` (351–358).
- `docs/DECISIONS.md`: ADR-0032 (286–297), ADR-0033 (299–304), ADR-0022 (175–184),
  ADR-0025 (214–224), ADR-0026 (226–237).
- `packages/core/src/dialogues/types.ts`: `CHOICE_CONSEQUENCE_TYPES` (13–22),
  `ChoiceConsequenceRevisionInput` (59–73), `ChoiceConsequenceRevisionSummary` (116–129).
- `packages/core/src/dialogues/validation.ts`: схема последствий (139–190), парсеры (221–230).
- `packages/core/src/dialogues/service.ts`: `mapPgError` (78–92), чтение последствий
  (203–212, 282–304, 468–488), создание (850–910), новая ревизия (912–973).
- `packages/db/drizzle/0000_extensions_and_enums.sql` (enum `consequence_type`, строка 17),
  `0002_content_entities.sql` (таблица 1–22, FK 324–328, unique index 462),
  `0009_integrity_checks_triggers.sql` (revision_no 43, targets CHECK 61, immutability
  trigger 156), `0027_dialogue_recommendation_evidence_guard.sql` (только рекомендации,
  к target matrix не относится).
- `packages/db/src/schema/content.ts` (398–429), `packages/db/src/schema/enums.ts` (88–95).
- `apps/web/app/api/dialogues/[dialogueId]/options/[optionId]/consequences/route.ts` (23–51),
  `.../consequences/[consequenceId]/revisions/route.ts` (26–57).
- `apps/web/app/dialogues/dialogue-editor.tsx` (44–52, 873–910, 962–966),
  `apps/web/app/dialogues/page.tsx` (168–173).
- `apps/worker/src/revisions.ts`: `ChoiceConsequenceContent` (97–107), descriptor (282–285),
  вставка (437–444).
- Тесты: `packages/db/tests/integrity.test.ts` (1298–1336, 1951–1966),
  `packages/core/tests/unit/dialogues.test.ts` (94–122),
  `packages/core/tests/integration/dialogues.test.ts` (158–189),
  `apps/web/e2e/dialogues.spec.ts` (90–106).
- `docs/TASKS.md` T-307 (строка 66), `docs/TASKS.md` T-607 (97–98),
  `docs/FEATURE_MATRIX.md` (строка 11).

> **Примечание о ADR-0033.** В постановке указан ADR-0033, но фактически ADR-0033
> (`docs/DECISIONS.md:299–304`) описывает только уточнённый CHECK для `note` в
> `guide_version_items` и не содержит правил для `choice_consequence_revisions`.
> Для последствий релевантны ADR-0032 (исторические ссылки и `num_nonnulls(...) <= 1`) и
> ADR-0022 (пример явной типизированной матрицы для `guide_version_items` и
> `checklist_items`, но не для последствий).

## 3. Действующее состояние схемы и приложения

### 3.1 Типы и целевые поля

`CHOICE_CONSEQUENCE_TYPES` (`packages/core/src/dialogues/types.ts:13–22`; тот же enum в
`packages/db/src/schema/enums.ts:88–95`):

| `consequence_type` | Что является целью в текущей схеме                                                            |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `reward`           | `target_quest_revision_id` / `target_step_revision_id` / `target_item_revision_id` / ни одной |
| `reputation`       | те же четыре варианта                                                                         |
| `quest_unlock`     | те же четыре варианта                                                                         |
| `quest_block`      | те же четыре варианта                                                                         |
| `dialogue_change`  | те же четыре варианта                                                                         |
| `item`             | те же четыре варианта                                                                         |
| `other`            | те же четыре варианта                                                                         |

Целевые поля (`choice_consequence_revisions`):

- `target_quest_revision_id uuid NULL` → `quest_revisions(id) ON DELETE RESTRICT`;
- `target_step_revision_id uuid NULL` → `quest_step_revisions(id) ON DELETE RESTRICT`;
- `target_item_revision_id uuid NULL` → `item_revisions(id) ON DELETE RESTRICT`.

### 3.2 Что уже гарантирует БД

- Только enum-значения `consequence_type` (7 значений) и `NOT NULL` для типа и описания
  (`0002_content_entities.sql:1–22`).
- Все три целевых поля nullable; FK проверяют существование соответствующей ревизии
  (`0002_content_entities.sql:324–328`).
- `CHECK num_nonnulls(target_quest_revision_id, target_step_revision_id, target_item_revision_id) <= 1`
  (`0009_integrity_checks_triggers.sql:61`, constraint
  `choice_consequence_revisions_targets_chk`): **не более одной** цели; отсутствие цели
  разрешено; две и более цели запрещены.
- `UNIQUE (choice_consequence_id, revision_no)` и partial unique index `is_current`
  (`0002_content_entities.sql:22, 462`), append-only trigger
  `choice_consequence_revisions_immutable_trg` (`0009_integrity_checks_triggers.sql:156`).
- **Нет ни одного CHECK или trigger, связывающего `consequence_type` с конкретным целевым
  полем или с обязательностью цели.** Миграция `0027` добавляет только evidence guard для
  рекомендаций диалоговых вариантов и не меняет `choice_consequence_revisions`.

### 3.3 Что реально валидирует приложение

- Zod-схема (`validation.ts:143–190`) принимает любое из 7 значений типа и любые
  комбинации nullable target-полей; `superRefine` проверяет только `targets.length > 1`.
- Сервис (`service.ts:850–910`, `912–973`) повторяет проверку `targets.length > 1`,
  проверяет существование option/consequence/source и вставляет строку; тип с целью не
  сопоставляется. Несуществующая цель даёт FK-ошибку, которую `mapPgError` (`service.ts:78–92`)
  переводит в `target_revision_not_found`.
- HTTP API (`.../consequences/route.ts:33–44`, `.../revisions/route.ts:36–50`) вызывает те же
  parser и service; дополнительной type-target проверки нет.
- Worker (`apps/worker/src/revisions.ts:437–444`) вставляет `request.content` в
  `choice_consequence_revisions` без type-target проверки; `assertConfirmedRevisionContent`
  проверяет только непустой объект.
- UI (`dialogue-editor.tsx:44–52, 873–910`) показывает все 7 типов и независимые селекты
  «Целевая ревизия задания / шага / предмета» с опцией «Нет». Подсказка прямо говорит:
  «можно указать не более одной точной ревизии цели. Строгая матрица consequence_type ↔
  target остаётся открытым вопросом T-307» (`dialogue-editor.tsx:962–966`; см. также
  `apps/web/app/dialogues/page.tsx:168–173`).

### 3.4 Что подразумевают существующие тесты и API (но это не утверждённая матрица)

- Unit-тест `packages/core/tests/unit/dialogues.test.ts:94–122` называется «keeps the existing
  open consequence target matrix but rejects multiple targets» и явно проверяет:
  `quest_unlock` + `targetQuestRevisionId` — **принимается**; `other` + quest + item —
  **отклоняется**; `other` без цели — **принимается**.
- DB integration-тест `packages/db/tests/integrity.test.ts:1298–1336` вставляет
  `consequence_type = 'item'` + `target_item_revision_id` и ожидает успех; вставка
  `item` + quest + item отклоняется CHECK; историческая ссылка на `item_rev1` остаётся
  неизменной после появления `item_rev2`.
- DB integration-тест `packages/db/tests/integrity.test.ts:1951–1966` вставляет `other` без
  цели (проверка immutability trigger).
- Integration-тест `packages/core/tests/integration/dialogues.test.ts:158–189` создаёт и
  пересматривает `reputation` с тремя `null`-целями; E2E
  `apps/web/e2e/dialogues.spec.ts:90–106` создаёт через UI `reputation` без выбранной цели.
- Ни один найденный тест не проверяет запрет пары «тип ↔ конкретная цель» (например,
  `reputation` + item) или обязательность цели для какого-либо типа. Все эти примеры
  описывают **текущее поведение реализации**, а не нормативное правило.

## 4. Доказательная матрица

Легенда состояний:

- **ALLOWED** — пара явно разрешена нормативным источником проекта (ADR/DATA_MODEL).
- **FORBIDDEN** — пара явно запрещена нормативным источником проекта.
- **ASSUMPTION ONLY** — вывод из названия типа/аналогии/привычной семантики; не правило.
- **UNDECIDED** — источник не даёт нормативного решения; требуется решение
  владельца/архитектора.

| `consequence_type` | `target_quest_revision_id` | `target_step_revision_id` | `target_item_revision_id` | Ни одной цели  |
| ------------------ | -------------------------- | ------------------------- | ------------------------- | -------------- |
| `reward`           | UNDECIDED                  | UNDECIDED                 | UNDECIDED                 | UNDECIDED      |
| `reputation`       | UNDECIDED                  | UNDECIDED                 | UNDECIDED                 | UNDECIDED [T3] |
| `quest_unlock`     | UNDECIDED [T1]             | UNDECIDED                 | UNDECIDED                 | UNDECIDED      |
| `quest_block`      | UNDECIDED                  | UNDECIDED                 | UNDECIDED                 | UNDECIDED      |
| `dialogue_change`  | UNDECIDED                  | UNDECIDED                 | UNDECIDED                 | UNDECIDED      |
| `item`             | UNDECIDED                  | UNDECIDED                 | UNDECIDED [T2]            | UNDECIDED      |
| `other`            | UNDECIDED                  | UNDECIDED                 | UNDECIDED                 | UNDECIDED [T4] |

**Итог матрицы:** все 28 клеток — `UNDECIDED`. Нормативно не установлена ни одна
конкретная пара; явно запрещённых пар среди 28 клеток тоже нет. Отдельное явное правило
существует только для комбинации **нескольких** целей: `num_nonnulls(...) <= 1`
(`0009_integrity_checks_triggers.sql:61`, ADR-0032 `docs/DECISIONS.md:294`) — оно
запрещает две и более цели независимо от типа.

Метки доказательств текущего поведения (не меняют статус `UNDECIDED`):

- `[T1]` unit-тест `packages/core/tests/unit/dialogues.test.ts:94–103` принимает
  `quest_unlock` + `targetQuestRevisionId`.
- `[T2]` DB-тест `packages/db/tests/integrity.test.ts:1298–1313` принимает `item` +
  `target_item_revision_id`.
- `[T3]` integration `packages/core/tests/integration/dialogues.test.ts:158–189` и E2E
  `apps/web/e2e/dialogues.spec.ts:90–106` принимают `reputation` без цели.
- `[T4]` unit `packages/core/tests/unit/dialogues.test.ts:114–121` и DB
  `packages/db/tests/integrity.test.ts:1951–1966` принимают `other` без цели.

## 5. Что явно сказано в источниках

1. Целевые поля — конкретные ревизии, а не стабильные id; историческая точность
   зафиксирована в `docs/DATA_MODEL.md:291, 356` и ADR-0032 (`docs/DECISIONS.md:286–297`).
2. На строку допускается не более одной цели: `CHECK num_nonnulls(...) <= 1`
   (`docs/DATA_MODEL.md:354`, `docs/DECISIONS.md:294`,
   `0009_integrity_checks_triggers.sql:61`).
3. Отсутствие цели (`0` non-null targets) текущей схемой разрешено для любого типа
   (CHECK `<= 1`), и это прямо отмечено в `docs/DATA_MODEL.md:358`.
4. В `docs/DATA_MODEL.md:358` и `docs/TASKS.md:66` прямо сказано: однозначной матрицы
   допустимых пар нет, угадывать соответствие типов целям нельзя, CHECK не добавлялся,
   T-307 остаётся `todo` до решения владельца/архитектора.
5. В `docs/DECISIONS.md:294` (ADR-0032) зафиксировано только ограничение «не более одной
   цели»; нормативного распределения целей по типам нет.
6. ADR-0033 (`docs/DECISIONS.md:299–304`) к последствиям не относится; он про `note` в
   `guide_version_items`.
7. Приложение и worker в настоящее время не применяют type-target правило; UI и
   документация явно называют матрицу открытой (`dialogue-editor.tsx:962–966`,
   `apps/web/app/dialogues/page.tsx:168–173`).

## 6. Что можно предположить, но нельзя считать правилом

Следующие соответствия выглядят привычными по названиям типов, но **не подтверждены**
нормативным источником и не должны попадать в CHECK или `DATA_MODEL.md` как правило без
решения владельца:

- `item` → `target_item_revision_id` (пример есть только в DB-тесте).
- `quest_unlock` / `quest_block` → `target_quest_revision_id` (для `quest_unlock` есть
  пример в unit-тесте; для `quest_block` примера нет).
- `reward` → item revision, quest revision, step revision или отсутствие цели — все
  варианты одинаково не определены.
- `reputation` → отсутствие цели (так в integration/E2E примерах), либо quest/step/item —
  нормативного выбора нет; отдельного поля репутации/фракции в таблице нет.
- `dialogue_change` → отсутствие цели или любая из трёх целей; отдельного поля
  `target_dialogue_*_revision_id` в таблице нет, поэтому «цель на диалог» без изменения
  схемы выразить нельзя.
- `other` → отсутствие цели (есть примеры) либо любая цель; семантика `other` не описана.
- Смысл `params` и `is_positive` для каждого типа не определён; `params` — свободный
  bounded JSON-объект (`validation.ts:139–142`), его схема не привязана к типу.

## 7. Неоднозначности, требующие решения

1. **Обязательность цели.** Для каждого типа не решено, обязательна ли цель, необязательна
   ли она или допустимы оба варианта (`none` + один из target-полей).
2. **Допустимые виды целей по типам.** Не решено, какие из `target_quest_revision_id`,
   `target_step_revision_id`, `target_item_revision_id` разрешены для каждого типа.
3. **`other`.** Должен ли `other` быть свободным (любая одна цель или отсутствие цели) или
   для него тоже нужна матрица/запрет целей?
4. **Недостающие виды целей.** Для `dialogue_change` в таблице нет target-ревизии диалога/
   узла/варианта; для `reputation` — поля репутации/фракции; для `reward` — ссылки на
   step reward / reward campaign. Решение «требовать цель» для этих типов может потребовать
   новых колонок/схемы (вне T-307) либо явного разрешения `none`/одной из существующих
   целей.
5. **Согласованность иерархии.** Если для одного типа разрешены и quest, и step revision,
   нужно ли проверять, что step revision принадлежит выбранному quest (или это не
   требуется)?
6. **Историческая vs текущая ревизия.** Любая историческая ревизия цели допустима или
   только `is_current`/определённая на момент создания? `DATA_MODEL.md:291, 356` говорит
   об исторической точности, но матрица не определяет ограничение на `is_current`.
7. **Существующие данные и миграция.** В БД могут быть строки, которые новый строгий CHECK
   отвергнет; ревизии append-only (`choice_consequence_revisions_immutable_trg`), поэтому
   массовая правка/удаление старых строк невозможна без отдельного решения о
   grandfathering/backfill/новой ревизии. Нужен план аудита существующих строк до миграции.
8. **Слои валидации.** Ограничиться PostgreSQL CHECK (после решения) или синхронно
   добавить правило в core validation, API, worker и UI? Сейчас все они, кроме DB FK и
   `<= 1`, не ограничивают пары.
9. **Семантика `params`/`is_positive`.** Нужна ли схема `params` по типам и должна ли она
   входить в CHECK (JSON Schema в БД или только приложение)?
10. **Судьба ADR.** Если матрица будет утверждена, нужен ли новый ADR/дополнение к ADR-0032
    и обновление `DATA_MODEL.md` §5; сейчас ADR-0033 менять нельзя (он о другом).

## 8. Последствия слишком строгого или слишком свободного CHECK

### Слишком строгий CHECK (до решения владельца)

- Может отклонить легальные последствия: например, `reward`/`reputation`/`dialogue_change`
  без цели или с целью, не совпадающей с догадкой; `other` с произвольной целью.
- Для `dialogue_change`, `reputation`, `reward` может потребовать цель, которой в таблице
  нет; тогда корректные данные станут невыразимыми без миграции схемы (новые колонки).
- Сломает существующие примеры/сценарии, которые сейчас проходят в unit/integration/E2E
  (`[T1]`–`[T4]`), и может заблокировать редактор/API/worker для ранее допустимых строк.
- Из-за append-only trigger старые несовместимые ревизии нельзя просто исправить UPDATE;
  миграция CHECK может упасть на существующих данных, потребуется отдельный план
  backfill/grandfathering.
- Ошибка в матрице станет дорогой: последующие изменения CHECK потребуют новых миграций и
  могут снова конфликтовать с неизменяемой историей.

### Слишком свободный CHECK (текущее состояние)

- Любая комбинация типа и одной цели (или отсутствия цели) остаётся допустимой; БД не
  помогает обнаружить семантически бессмысленные последствия.
- Потребители (UI-сводки, будущие расчёты прохождения, impact/аналитика) не могут
  опираться на то, что цель соответствует типу; потребуется доверять данным или повторять
  проверки в приложении.
- T-307 и критерий приёмки остаются открытыми; данные могут накапливать комбинации, которые
  потом трудно исправлять из-за append-only ревизий.
- При этом немедленного runtime-дефекта нет: текущий код последствия не исполняет и не
  интерпретирует их семантику, а UI лишь отображает описание/параметры.

## 9. Минимальный набор решений владельца/архитектора

Достаточно принять следующие решения (все — обязательные; без них матрица остаётся
`UNDECIDED`):

1. **Матрица 7 × 4:** для каждого типа (`reward`, `reputation`, `quest_unlock`,
   `quest_block`, `dialogue_change`, `item`, `other`) перечислить допустимые исходы:
   `none`, `quest`, `step`, `item` (можно несколько альтернатив, но на строку всё равно
   не более одной цели). Для каждого типа указать, является ли допустимый набор
   обязательным/необязательным и есть ли хотя бы один допустимый исход.
2. **Свобода `other`:** разрешить `other` любую одну цель/отсутствие цели или ограничить
   отдельным правилом (и каким).
3. **Ограничения на исторические/текущие цели и иерархию:** нужно ли требовать
   `is_current` или согласованность step↔quest; или явно разрешить любую существующую
   ревизию.
4. **Политика существующих данных:** как поступить со строками, не проходящими новую
   матрицу (аудит, grandfathering, новая ревизия, отдельная миграция); допустима ли
   блокировка миграции при наличии таких строк.
5. **Область внедрения:** только PostgreSQL CHECK или также core validation/API/worker/UI;
   нужна ли валидация `params` по типам; нужен ли новый ADR/дополнение к ADR-0032.

## 10. Иллюстративный SQL CHECK (не миграция)

Ниже — **только шаблон структуры** для будущего решения. Он не является готовым SQL,
не должен применяться и намеренно не содержит догадочных пар: вместо предикатов стоят
маркеры `<OWNER_APPROVED_...>`, потому что матрица `UNDECIDED`.

```sql
-- ILLUSTRATIVE ONLY — NOT A MIGRATION. DO NOT APPLY.
-- Requires owner/architect decision for all 7 types first.
ALTER TABLE choice_consequence_revisions
  ADD CONSTRAINT choice_consequence_revisions_target_matrix_chk
  CHECK (
    CASE consequence_type
      WHEN 'reward' THEN (<OWNER_APPROVED_TARGET_PREDICATE_FOR_reward>)
      WHEN 'reputation' THEN (<OWNER_APPROVED_TARGET_PREDICATE_FOR_reputation>)
      WHEN 'quest_unlock' THEN (<OWNER_APPROVED_TARGET_PREDICATE_FOR_quest_unlock>)
      WHEN 'quest_block' THEN (<OWNER_APPROVED_TARGET_PREDICATE_FOR_quest_block>)
      WHEN 'dialogue_change' THEN (<OWNER_APPROVED_TARGET_PREDICATE_FOR_dialogue_change>)
      WHEN 'item' THEN (<OWNER_APPROVED_TARGET_PREDICATE_FOR_item>)
      WHEN 'other' THEN (<OWNER_APPROVED_TARGET_PREDICATE_FOR_other>)
      ELSE false
    END
  );
```

После утверждения каждый `<...>` должен стать явным предикатом над
`target_quest_revision_id`, `target_step_revision_id`, `target_item_revision_id`;
существующий CHECK `num_nonnulls(...) <= 1` может быть сохранён как независимая
дополнительная защита. До утверждения никакой CHECK не добавляется.

## 11. План будущих PostgreSQL integration-тестов (после утверждения матрицы)

1. **Полная таблица положительных и отрицательных пар.** Для каждого из 7 типов и каждого
   исхода (`none`, quest, step, item) — минимум один insert с реальными тестовыми
   ревизиями; ожидать успех для разрешённых клеток и `23514` (новый CHECK) для запрещённых.
2. **Обязательность цели.** Для типов, где цель обязательна, — `none` отклоняется; где
   `none` разрешён — принимается; для типов с альтернативами — проверить каждую
   разрешённую альтернативу.
3. **Не более одной цели.** Для каждого типа сохранить существующие отрицательные кейсы
   с двумя/тремя целями; ожидать `23514` независимо от нового CHECK.
4. **FK и историческая точность.** Несуществующая revision-id даёт `23503`
   (в сервисе — `target_revision_not_found`); ссылка на старую (не `is_current`)
   ревизию принимается/отклоняется согласно решению п. 3.6.
5. **Неизменяемость.** UPDATE/DELETE `choice_consequence_revisions` по-прежнему
   отклоняются trigger; новая ревизия через `createChoiceConsequenceRevision` следует
   утверждённой матрице.
6. **Все пути записи.** Синхронные проверки для core validation (`parseChoiceConsequenceCreateInput`,
   `parseChoiceConsequenceRevisionInput`), service create/revision, HTTP API, worker
   `createRevision` и UI-селектов; положительные и отрицательные сценарии на каждом слое,
   если решение п. 5 требует синхронизации.
7. **Миграция и существующие данные.** Аудит существующих строк на соответствие матрице;
   up/down миграция на чистой БД; поведение при наличии несовместимых строк согласно
   решению о grandfathering/backfill; проверка `db:check`/drift.
8. **Регрессии.** Не изменять существующие тесты ради подгонки под догадочную матрицу;
   после утверждения обновить/добавить тесты отдельным PR с явной ссылкой на решение
   владельца.

## 12. Что невозможно проверить без решений

- Все 28 клеток матрицы: нельзя написать ни положительный, ни отрицательный тест как
  нормативное ожидание, пока не утверждены допустимые исходы для каждого типа.
- Нельзя проверить, является ли отсутствие цели допустимым для конкретных типов (кроме
  того, что текущая схема его принимает).
- Нельзя проверить запрет пары «тип ↔ цель», которого нет в текущем коде.
- Нельзя выбрать между существующими колонками и новыми target-колонками для
  `dialogue_change`/`reputation`/`reward` без архитектурного решения.
- Нельзя составить финальный SQL CHECK, отрицательные кейсы `23514`, план миграции
  существующих строк и критерии приёмки T-307 до решений п. 9.

---

**Статус документа:** `PROPOSED — OWNER/ARCHITECT DECISION REQUIRED`.
Матрица не утверждена; никакой DB constraint, миграция, изменение Drizzle schema, API,
типов, runtime-валидации или существующих тестов в рамках T-307 не выполнялись.
