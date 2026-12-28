# Гайды и неизменяемые версии — T-304

Документ фиксирует доменный контракт версий гайда. Полноценные страницы просмотра, переключатель версий, freshness banner и полнотекстовый поиск относятся к T-306.

## Жизненный цикл

Каждый гайд имеет стабильный `guides.id` и `slug`. Его версии нумеруются отдельно и монотонно по `guide_id`.

| Переход                                                | Разрешено    | Условие                                                                                       |
| ------------------------------------------------------ | ------------ | --------------------------------------------------------------------------------------------- |
| создание → `draft`                                     | Да           | Только через owner-only API; новый номер назначается под транзакционной advisory-блокировкой  |
| `draft` → `in_review`                                  | Да           | Сохранённый SHA-256 совпадает с каноническим snapshot                                         |
| `in_review` → `published`                              | Да, один раз | SHA-256 повторно проверен; `published_at` и `published_by` устанавливаются в этом же переходе |
| `published` → `needs_review` / `outdated` / `archived` | Да           | Содержимое snapshot и его hash остаются неизменными                                           |
| любой другой переход                                   | Нет          | PostgreSQL trigger отклоняет изменение                                                        |
| прямая вставка со статусом `published`                 | Нет          | PostgreSQL trigger требует сначала создать `draft`                                            |

Ни сервис, ни SQL не могут заменить уже сохранённые `content_snapshot`, `content_hash`, номер версии, происхождение или идентификатор гайда. Версия, которая когда-либо была опубликована, не удаляется.

## Snapshot и контроль целостности

`content_snapshot` — самодостаточный JSONB-документ. Его сериализация:

- рекурсивно сортирует ключи объектов;
- сохраняет порядок массивов (порядок пунктов гайда значим);
- отклоняет Date, undefined, циклические ссылки, NaN/Infinity и не-JSON объекты;
- ограничивает сериализованный документ 2 МиБ.

`content_hash` — lowercase SHA-256 hex от UTF-8 канонической JSON-строки. Хеш вычисляется при создании и перепроверяется при переходе на ревью, публикации и чтении. Переданный клиентом хеш никогда не принимается на веру.

В snapshot должен быть массив `items`. Для каждого элемента с индексом `n`:

- `position` равен `n`;
- `itemType` совпадает с `guide_version_items.item_type`;
- для ссылочного типа `revisionId` точно совпадает с единственным соответствующим FK (`quest_revision_id`, `quest_step_revision_id`, `dialogue_option_revision_id`, `map_marker_revision_id`, `collectible_revision_id` или `reward_campaign_revision_id`);
- для `note` текст `note` совпадает с колонкой БД.

Согласованность проверяется дважды: core service до вставки и отложенным PostgreSQL constraint trigger при `COMMIT`. Поэтому обход HTTP/API прямым SQL не позволяет связать snapshot с другой ревизией или подменить текст заметки. Уже существующие исторические пустые JSON-объекты без `guide_version_items` сохраняются для обратной совместимости; новые версии, создаваемые сервисом, всегда содержат `items: []` даже при пустом списке.

## Owner-only API

Все endpoints требуют owner session, используют CSRF для POST и отвечают с `Cache-Control: no-store`.

| Метод и путь                                           | Назначение                                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `GET /api/guides`                                      | Список гайдов и краткие сведения о последней опубликованной версии            |
| `POST /api/guides`                                     | Создать стабильную запись гайда                                               |
| `GET /api/guides/{slug}/versions`                      | История версий и статусы                                                      |
| `POST /api/guides/{slug}/versions`                     | Создать `draft` с source, optional game version/change event и snapshot items |
| `GET /api/guides/{slug}/versions/{versionNo}`          | Просмотреть точную версию, включая неопубликованный draft (только владелец)   |
| `POST /api/guides/{slug}/versions/{versionNo}/review`  | Перевести `draft` в `in_review`                                               |
| `POST /api/guides/{slug}/versions/{versionNo}/publish` | Опубликовать проверенную версию                                               |

Создание версии атомарно: вставка строки `guide_versions` и всех `guide_version_items` выполняется в одной транзакции. При неверной ссылке, хеше или snapshot вся транзакция откатывается. Повторный запрос не создаёт вторую запись с тем же номером версии.

## Чтение

`getGuideVersionSnapshot` выбирает строку `guide_versions` по guide slug и номеру версии и возвращает сохранённый `content_snapshot`. Он намеренно **не JOIN-ит живые таблицы ревизий** при рендеринге. После публикации нового quest/dialogue/map/reward revision старая версия гайда продолжает показывать тот же JSON и тот же hash.

Список версий читает только метаданные. Просмотр непубликованной версии возможен только через owner-only API; обычная выборка по умолчанию возвращает только `published`.

## Проверки и границы задач

- P1–P7 и N1–N13 для `guide_version_items` уже реализованы в `packages/db/tests/integrity.test.ts`; T-304 не дублирует этот CHECK.
- T-304 adds lifecycle publication, canonical snapshot hashing/validation, exact snapshot-to-pinned-reference consistency via a deferred PostgreSQL trigger, owner-only API and PostgreSQL 18 regressions. It reuses the append-only `guide_version_items` trigger introduced in migration `0009`; the item-type/FK CHECK is not duplicated.
- T-305 отдельно проверяет impact/needs-review поведение при последующем изменении зависимых условий, связей, последствий и кампаний.
- T-306 добавляет пользовательские страницы гайдов, version selector, freshness banner и search/SEO в пределах приватного доступа.
