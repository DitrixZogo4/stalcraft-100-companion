# Первичная верификация источников — 2026-12-26

## Статус

T-206 начата. Идентичность ключевых официальных ресурсов и базовые условия их использования подтверждены по первичным страницам EXBO/Steam. Подтверждённый предметный датасет зарегистрирован в БД неактивно; importer ещё не реализован. Это не означает разрешение на автоматический сбор или повторное размещение игровых материалов.

На этой итерации:

- найден и подтверждён дополнительный S0-источник EXBO — stalzone-database на GitHub, с публичной Apache-2.0 license и официальным разрешением на GitHub API retrieval/embedding icons;
- docs/SOURCES.md обновлён фактическим реестром кандидатов, tiers и текущих режимов использования;
- единственный зарегистрированный источник — `stalzone_item_database_github`, добавленный миграцией `0022` в `sources` с `is_active=false`;
- для него сохранён только endpoint `GET https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main`; `source_snapshots` и `monitor_jobs` не создавались;
- автоматический HTTP polling и импорт/запись JSON/иконок не включались; создан только чистый per-file parser `packages/core/src/items/exbo.ts` с unit-тестами, он не выполняет запросы и не записывает данные;
- manual_owner_observation остаётся отдельным ручным seed-источником и никогда не опрашивается.

## Верифицированные факты

### Официальные ресурсы и источники S0/S1

1. **Официальный сайт.** Глобальная лицензия EXBO определяет Website как stalcraft.net и его поддомены. Это подтверждает официальный домен, но не даёт разрешения на произвольное копирование материалов.
2. **Официальный STALZONE API.** Официальная статья EXBO Support называет API официальным и описывает OAuth, базу предметов, сведения о юнитах/персонажах и аукцион. Документация API говорит, что production application должна быть зарегистрирована и одобрена через API Management Bot. API находится в early beta; endpoints могут меняться. Проверенная документация не подтверждает endpoint для квестов/диалогов.
3. **Steam AppID 1818450.** Страница Steam указывает EXBO в качестве разработчика и издателя и содержит developer announcements/patch notes. На 2026-12-26 в выдаче страницы виден патч от 2026-12-23. Пока только ручная ссылка/проверка объявления; политика автоматической републикации не установлена.
4. **Support и форум.** Support EXBO — официальный источник документации и справочных статей. Форум EXBO является официальным ресурсом, но посты могут быть пользовательскими: статус каждого автора/поста проверяется отдельно.
5. **Глобальные сообщества.** Правила EXBO Global Cosplay Contest 2026 перечисляют Discord, Reddit, Facebook, X и Telegram как официальные ресурсы. Подтверждение канала не превращает весь пользовательский контент в официальные утверждения.
6. **Русскоязычные каналы.** VK и Telegram перечислены в сообщении на форуме EXBO как русскоязычные официальные ресурсы, но аккаунтную связь с правообладателем нужно дополнительно подтвердить перед активацией.

### Официальный предметный датасет S0 — EXBO-Studio/stalzone-database

Официальная страница Items Database указывает, что данные предметов хранятся в JSON, обновления автоматически попадают в репозиторий при обновлении игры, файлы можно получать через GitHub API, а icons можно напрямую встраивать в веб-сайт. Проверенная копия GitHub репозитория имеет Apache-2.0 LICENSE; последние данные на момент проверки: upstream commit от 2026-12-23, автор EXBO (contact@exbo.ru), дерево 26,285 entries, в том числе 20,203 JSON и 4,791 PNG. Корневые каталоги включают global и ru; присутствуют items, icons, achievements, barter_recipes, hideout_recipes, listing и stats. Репозиторий не подтверждает наличие полного набора квестов/диалогов.

Для дальнейшей синхронизации: отслеживать commits/main через GitHub REST API, использовать commit SHA как версию источника, извлекать только whitelisted JSON/category files и нужные icons, применять низкую частоту запросов и ETag/backoff. В приложении сохранять копию Apache-2.0 LICENSE и атрибуцию EXBO-Studio; не импортировать все 20k файлов без schema/size/category validation.

## Первичная проверка структуры item dataset

На upstream commit `516f784d1ddc3e69b3d7311424383a32751b914d` найдено 2 388 основных JSON item files в `global/items` (без `/_variants/`); максимальный размер основного файла — 109 978 bytes. Имена предметов представлены либо `name.type=translation` с `lines` для языков, либо `name.type=text` с общей строкой. Официальная документация указывает, что `@` внутри текста следует отображать как перенос строки. ID — непрозрачная case-sensitive строка (в путях могут встречаться пробелы); категория повторяет путь под `items/`. JSON может содержать дополнительные поля `infoBlocks`, `status`, `color` и т. п., поэтому парсер сохраняет исходный объект без переписывания неизвестных полей. `EXBO_ITEM_MAX_JSON_BYTES` установлен в 256 KiB — выше максимума измеренной выборки.

Первый pure parser `packages/core/src/items/exbo.ts` и unit suite `packages/core/tests/unit/exbo-items.test.ts` проверяют ID/path/category, оба supported name types (`translation` и `text`), safe relative paths, размер, JSON validity и пропускают variant files. Парсер не делает HTTP-запросов и не меняет БД. Запись каталога `items/item_revisions`, загрузка иконок и import preview остаются будущими шагами.

## Community-источники S2/S3

- Русская STALCRAFT Wiki на wiki.gg позиционирует себя как энциклопедию, написанную и поддерживаемую игроками; на главной странице указано 0 активных редакторов и 1027 статей (снимок на дату индексации).
- Её licensing page указывает CC BY-SA 3.0 (Unported), а актуальные footer отдельных страниц показывают CC BY-SA 4.0, если не указано иное. Следовательно, нельзя предполагать одну общую версию лицензии для всех страниц и файлов: фиксировать точную лицензию каждой используемой страницы; игровые assets могут иметь отдельные права.
- Wiki и индивидуальные видео/гайды — вспомогательные источники для поиска зацепок. Критичные сведения о шагах, выборе диалога, награде и координатах должны подтверждаться источником более высокого tier либо ручным observation владельца.

## Юридические и технические ограничения

Проверенная глобальная лицензия EXBO Launcher указывает редакцию от 2025-10-15:

- §3.2 разрешает производные работы через официальный STALCRAFT: X API при соблюдении API Rules;
- §4.1.4–4.1.5 запрещают массовый разбор/получение данных в игре, автоматизированное использование игры и чрезмерную нагрузку;
- §4.1.15 ограничивает копирование, распространение, публикацию и иное использование материалов сайта/ресурсов и объектов интеллектуальной собственности EXBO, кроме разрешённых случаев;
- §4.1.16 запрещает извлечение технологии/данных, reverse engineering и перехват сетевого трафика к игровым серверам/от них.

**Вывод:** не создавать scraper сайта/форумов, не парсить клиент или игровые файлы, не перехватывать трафик, не копировать полные игровые диалоги/изображения/страницы. Использовать официальный API только после approval и только в рамках актуальных API Rules. Для непокрытых API фактов применять ручное наблюдение и минимально необходимые ссылки/цитаты после проверки прав.

API Terms (проверены 2026-12-26) допускают платный доступ и рекламу при соблюдении применимого закона и EULA, запрещают продажу/распространение пользовательских персональных данных без явного согласия и могут быть изменены EXBO без предварительного уведомления. API access остаётся request-based и требует одобрения.

## Осталось для завершения T-206

1. Владелец запрашивает production API approval через API Management Bot с EXBO account и сохраняет решение/условия.
2. Сверяем точный список API endpoints с потребностями приложения: items/units/auction подтверждены; quest/dialogue/location coverage не считать существующим до появления документации.
3. Отдельно проверяем условия Steam, wiki.gg, Discord и выбранных UGC-площадок для технического получения и повторного использования.
4. Вносим approved sources через owner-only /sources без активации по умолчанию; тестируем только разрешённый и ограниченный fetch.
5. Активируем мониторинг только для источников с записанной правовой/технической проверкой. Отклонённые кандидаты оставляем с объяснением.

## Ссылки

- Official item database: https://github.com/EXBO-Studio/stalzone-database (Apache-2.0)
- Items Database documentation: https://eapi.stalzone.com/items.html
- EXBO Global Launcher Licence: https://exbo.net/legal/gl_launcher_licence.pdf
- STALZONE API overview: https://eapi.stalzone.com/overview.html
- STALZONE API registration: https://eapi.stalzone.com/registration.html
- STALZONE API Terms: https://eapi.stalzone.com/terms.html
- Official API Support article: https://support.exbo.net/en/help-center/articles/65/65/214 (links to eapi.stalzone.com)
- EXBO official Russian resources list: https://forum.exbo.net/d/174501-kiberbezopasnost-v-seti-i-igrah/15
- Steam listing: https://store.steampowered.com/app/1818450/STALCRAFT_X/
- EXBO Global contest rules: https://exbo.net/legal/gl_cosplay_contest_rules_2026.pdf
- EXBO forum resource list: https://forum.exbo.net/d/174501-kiberbezopasnost-v-seti-i-igrah/15
- Community wiki licensing policy: https://stalcraft.wiki.gg/ru/wiki/STALCRAFT_Wiki:Авторское_право
- Example wiki page footer showing CC BY-SA 4.0: https://stalcraft.wiki.gg/ru/wiki/Ключи_от_сейфа_Чёрного_Рынка

## Runtime and source-registry safeguards added after initial verification

The approved GitHub item database is still a manual Preview/Apply source, not a regular monitor target. To enforce that boundary:

- the owner source registry reports `stalzone_item_database_github` as protected and rejects edits through `updateSource`;
- PostgreSQL migration `0025_protect_exbo_item_source` rejects direct UPDATE attempts that enable the seed or change the reviewed GitHub endpoint, source type, tier, or bounded fetch policy (SQLSTATE `23514`);
- the existing no-delete trigger prevents physical deletion;
- Preview/Apply remain separate explicit tasks and use the pinned commit/archive digest. No `monitor_jobs`, source snapshots, or scheduler entry is introduced by this migration.

The database now expects **26 migrations / 71 tables**. This additional protection does not constitute production API approval and does not authorize scrapers for other EXBO/community surfaces.

## Проверка фактического upstream tree (commit 516f784d)

GitHub tree metadata для официального EXBO snapshot `516f784d1ddc3e69b3d7311424383a32751b914d` проверены по `global` и `ru` с `recursive=1` (оба ответа `truncated=false`): всего 26 280 tree entries и 951 461 429 bytes (~907 MiB) файлового содержимого. Среди них 4 803 базовых JSON предметов (130 571 194 bytes / 124,5 MiB), 15 390 JSON-файлов под `_variants` (будут пропущены scanner-ом), 4 791 PNG-иконка (65 498 546 bytes / 62,5 MiB). Largest base item JSON — 110 001 bytes; largest PNG — 103 353 bytes. Пределы T-206 — 40 000 TAR entries, 6 000 базовых item JSON, 180 MiB JSON bytes, 6 000 PNG, 80 MiB PNG bytes, 2 MiB на PNG и 256 KiB на item JSON — соответствуют этим текущим tree counts/sizes. Tree entries не включают TAR header/padding overhead, и эта сверка не заменяет фактический архивный Preview/PNG parse в рабочем worker. Проверены реальные примеры путей/схемы: `global/items/backpacks/0ndk.json` → `global/icons/backpacks/0ndk.png`, `global/items/weapon/assault_rifle/0r2g1.json`, `global/items/artefact/gravity/1k4q.json`; parser fixture покрывает single-segment category `backpacks`. Категории без явного type mapping намеренно остаются `other`, без guesswork.

## Latest CI observation (2026-12-26)

PR #34's latest normal CI run [51993271280](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/51993271280), for head `893b4113a09efddc367e9cd22b46cb9591957d71`, ended with all 11 jobs reporting `runner_id=0`, `steps=0` and no logs. The `ubuntu-latest` labels were present; no runner was allocated and no step executed. The push-CI run on the current main SHA [51972167258](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/51972167258) exhibits the same pre-runner failure in all 10 applicable jobs. A temporary probe with exactly one `ubuntu-latest` job and one `echo` step, no checkout, secrets, or third-party actions, also failed with the same symptom in run [51987550672](https://github.com/DitrixZogo4/stalcraft-100-companion/actions/runs/51987550672); the temporary workflow was deleted. At the time of inspection, this repository had no other active jobs. The connected GitHub integration cannot inspect other repositories or account-wide runner usage, so an account-level limit or billing restriction cannot be confirmed from this connection.

## Account-level runner diagnostics

GitHub's current [Actions limits documentation](https://docs.github.com/en/actions/reference/limits) lists standard hosted-runner concurrency as account-wide and plan-dependent: Free 20, Pro 40, Team 60, Enterprise 500 concurrent jobs. The [GitHub-hosted runner usage guide](https://docs.github.com/en/actions/how-tos/manage-runners/github-hosted-runners/view-current-jobs) says owners can inspect active jobs and the maximum in **Settings → Actions → Runners → GitHub-hosted runners → All jobs usage**. The private repository's current run set has no other active jobs, but other repositories under the same owner may consume shared slots. This is a plausible diagnostic branch, not an established cause: the account plan and current active-job count are not visible through the connected permissions. The owner should also check Actions billing and remaining included compute usage; GitHub documents that private-repository hosted-runner usage draws from the account's included compute allowance, and additional usage may be blocked without a valid payment method. If usage/capacity is not exhausted and the failure persists, include the PR run, main push run, and minimal-probe run IDs in a GitHub Support request.

## Дополнительная проверка Apply

При ручной проверке после первоначальной реализации обнаружен пограничный случай в защите происхождения каталога: если текущая ревизия предмета принадлежала EXBO, но одна из более ранних ревизий принадлежала другому источнику, прежняя проверка могла не заметить чужую историю. Исправление проверяет все ревизии предмета до проверки идемпотентности и до создания следующей ревизии. Добавлен отдельный регрессионный тест для сценария «текущая ревизия EXBO + историческая ревизия другого источника». Этот тест пока не исполнен: GitHub Actions не назначает runner (runner_id=0, без шагов и логов), поэтому наличие теста не следует трактовать как подтверждённое прохождение.

## Конкурентный доступ к ревизиям

В дополнительном статическом ревью обнаружен риск несовместимого порядка блокировок: общий `createRevision` сериализует изменения через `pg_advisory_xact_lock(hashtext('stalcraft.revision'), hashtext('item:<itemId>'))`, тогда как EXBO Apply сначала блокировал строки предмета/ревизии. Apply теперь сначала разрешает ID без row lock, затем берёт тот же advisory transaction lock и только после него выполняет `SELECT ... FOR UPDATE` предмета и ревизий. Это единый порядок сериализации со всеми остальными writers item revisions. Unit regression assertions проверяют SQL lock key и порядок операций; тест ещё требует реального запуска CI.

## S3 bucket provisioning для локального Compose

Статический аудит Compose обнаружил, что `minio` healthcheck подтверждает только доступность сервера; сам сервис не создавал default `S3_BUCKET=stalcraft-snapshots`. Существующий CI smoke проверял запись в отдельный `stalcraft-smoke` bucket, поэтому не гарантировал готовность bucket, используемого `createS3SnapshotStorage` и T-206 icon Apply. Добавлены `docker/minio/ensure-bucket.sh` и одноразовый `minio-init`: после healthcheck MinIO он выполняет SigV4 HEAD настроенного bucket, создаёт его через PUT только при 404, повторно проверяет результат и завершает работу ошибкой при неожиданном HTTP статусе. Worker ждёт `minio-init` с `service_completed_successfully`. CI smoke теперь проверяет HEAD именно `stalcraft-snapshots`. Это изменение относится к local Compose; production bucket должен быть заранее provisioned инфраструктурой.

## PNG integrity and Apache attribution review (2026-12-27)

Static review found that checking PNG signatures, chunk boundaries and CRCs alone did not prove that the IDAT zlib stream or decoded scanline layout was valid. Commit `8cfe7c07bb91e53514184ca1a7bd05bffc15dd31` adds bounded inflation (`maxOutputLength` derived from declared dimensions), exact decompressed byte-count checks, zlib input-consumption checks, valid row-filter checks, Adam7 scanline sizing and consecutive-IDAT/PLTE ordering checks. Unit regression cases cover malformed zlib data, short scanlines, invalid filter byte and trailing compressed bytes. The tests ran on a GitHub-hosted runner in PR CI run `52093986795`: `packages/core/tests/unit/exbo-icon.test.ts` passed all 4 tests. The overall run was cancelled after follow-up commits, and the complete CI suite has not yet passed.

The upstream repository root exposes `LICENSE` (Apache-2.0) and no `NOTICE` file. The Companion branch now retains the complete upstream Apache-2.0 license text at `third_party/licenses/EXBO-Stalzone-Apache-2.0.txt` and attributes the imported item JSON/icons in `THIRD_PARTY_NOTICES.md`. This is a third-party notice only; it does not apply Apache-2.0 to the Companion's own source code.

## Проверка после публикации репозитория (2026-12-27)

После перевода репозитория в Public GitHub начал назначать стандартные hosted runners. Это подтвердило, что предыдущие ошибки с `runner_id=0` были связаны с доступностью Actions для приватного репозитория, а не с выполнением тестовых шагов.

Реальные CI-прогоны выявили и привели к исправлениям:

- незакрытое SQL-выражение ограничения `item_revisions_upstream_commit_sha_chk` в Drizzle-схеме; схема восстановлена от `main` с сохранением только шести T-206 provenance-полей и двух CHECK constraints;
- отсутствующий импорт `EXBO_ITEM_MAX_JSON_BYTES` в архивном scanner;
- два тестовых payload, у которых категория не совпадала с путём исходного JSON;
- устаревшая строковая метка SQL в unit assertion для Apply-транзакции.

Форматирование выполнено штатной командой `pnpm format`; последующая `pnpm format:check` завершилась успешно в formatter run `52094378067`. Форматирующий commit — `ec2c764b67208fecc1f9d12435d76ebded0fee74`.

Это подтверждает только проверку форматирования. Полный PR CI на конечном SHA после форматирования ещё должен завершить все стандартные jobs успешно; до этого T-206 не готов к merge.
