# План миграции STALCRAFT Companion в Windows Desktop Utility

**Статус:** рабочий план D0–D7; Gate A одобрен владельцем 2026-12-29; Gate B не выдан.  
**Целевая поставка:** один NSIS setup.exe из GitHub Releases; локальная работа, офлайн-доступ к сохранённому контенту, без установки Node.js/PostgreSQL/Docker пользователем и без платного хостинга.

## Принципы

1. Не переписывать приложение целиком одним PR.
2. Gate A разрешает только изолированный D0 PoC. Перенос продуктового кода начинается после успешного D0, независимого ревью и Gate B.
3. Не удалять существующий веб-код, PostgreSQL-схему, миграции, S3 или pg-boss до доказанной desktop parity и отдельных PR.
4. Сохранять доменную логику и тесты там, где это возможно; PostgreSQL SQL/DDL/trigger semantics переносить явно.
5. Обновления приложения и контента не перезаписывают профили, прогресс, настройки и пользовательские файлы.
6. Игровые утверждения сохраняют источник и уровень достоверности. Игровые данные не выдумываются. manual_owner_observation никогда не опрашивается автоматически.
7. Все DB writes проходят через единственный DB actor/StorageAdapter; сервисы не получают raw SQLite connection.
8. Сначала перенос реально реализованных функций, затем отдельная разработка ещё не реализованных персонажей, прогресса, карты и наград.

## Gate A / Gate B

- **Gate A — выдан 2026-12-29:** владелец одобрил направление D и локальную модель доступа, разрешив только изолированный PoC experiments/d0-desktop-poc в отдельной ветке/Draft PR.
- **Gate B — не выдан:** ADR-0035 остаётся proposed. После D0a + D0b, полного pass критериев, независимого ревью и отдельного решения владельца ADR может быть принят (accepted).
- До Gate B запрещены перенос продуктовых модулей, изменение main, миграция текущих приложений/БД и удаление legacy.

## Этапы и критерии выхода

### D0 — Изолированный desktop PoC

D0 выполняется после Gate A и состоит из двух проверяемых частей.

**D0a — вертикальный срез, IPC и целостность**

- Создать экспериментальный workspace в experiments/d0-desktop-poc/: Tauri 2 + Rust, React/TypeScript/Vite и Node.js sidecar 26.15.0.
- Реализовать JSONL stdio RPC с requestId, allowlist, readiness после DB open/migrations, bounded queue, backpressure, timeout, heartbeat и graceful shutdown.
- Главный поток sidecar обслуживает IPC/heartbeat; SQLite connection принадлежит отдельному worker_threads DB actor.
- Реализовать SQLite StorageAdapter, BEGIN IMMEDIATE, transaction lease, сериализацию writer и beforeCommit строго до COMMIT в той же транзакции.
- Срез guides: createGuideDraftVersion → submit → publish → listGuides.
- Проверить immutability trigger, append-only revisions, pinned refs, commit-hook failure → полный ROLLBACK.
- Провести bypass tests: INSERT OR REPLACE, UPDATE OR REPLACE, autocommit DML, PRAGMA/ATTACH/transaction keywords, multi-statement SQL, recursive_triggers, interleaving RPC, nested transaction lease.
- Проверить trusted_schema=OFF: каждый trigger/CHECK реально исполняется на DML; application UDF не используется в schema objects.
- Проверить crash kill sidecar посреди транзакции и после restart выполнить PRAGMA integrity_check.

**D0b — упаковка, производительность и обновление**

- Сравнить Node SEA, pkg-совместимый вариант, node.exe + resources; отдельно node:sqlite и better-sqlite3 13.x на Windows x64.
- Собрать NSIS setup.exe; определить WebView2 downloadBootstrapper/offlineInstaller, измерить compressed installer и время запуска.
- Проверить отдельную Windows 11 x64 VM/Sandbox: where node не находит Node; PostgreSQL services и Docker отсутствуют; записать OS/build/machine details, SHA-256 installer и транскрипт.
- Нагрузочный профиль: 32 клиента (24 read-only health/list + 8 draft-create writes), тестовый набор 100 guides/500 versions; ноль потерянных/дублированных записей; p95 read ≤ 500 мс, p95 write ≤ 1,0 с.
- RPC request и response ограничены отдельно: UTF-8 размер каждого ≤ 4 MiB; превышение до обработки возвращает MESSAGE_TOO_LARGE, без частичного выполнения.
- Heartbeat при backup/import: p95 ≤ 100 мс, максимум ≤ 500 мс. Restart ≤ 10 с от подтверждённого завершения процесса до первого успешного health RPC.
- Cold start ≤ 2,0 с от запуска приложения до первого успешного health RPC; не менее 30 измерений, median/p95, фиксированная reference VM и описанная тестовая БД.
- Проверить backup/restore на WAL, принудительный kill sidecar и updater N→N+1 с реальной заменой sidecar.exe.
- Цель сжатого NSIS installer ≤ 60 MiB; при превышении D0 не объявляется pass без отдельного решения владельца.

**Выход D0:** D0a и D0b полностью пройдены, есть CI артефакты, измерения и протокол чистой VM. Gate B рассматривается только после независимого ревью. Hosted windows-latest подтверждает сборку/тесты, но не заменяет чистую Windows VM.

### D1 — Основа desktop-приложения

- Создать продукционный desktop workspace после Gate B: Tauri 2, React/TypeScript/Vite, Rust commands и sidecar lifecycle.
- Реализовать spawn, ready, health, restart/backoff, stderr logging, graceful shutdown и строгий JSONL RPC.
- Включить Windows Job Object kill-on-close и tauri-plugin-single-instance.
- При закрытии/updater прекратить новые RPC, завершить/откатить transaction, дождаться DB actor, выполнить WAL checkpoint, закрыть DB connections и дождаться выхода sidecar.
- Создать %LOCALAPPDATA%/StalcraftCompanion/ со структурой user.db/content/media/backups/logs.
- Локальный owner bootstrap создаёт единственную owner/profile запись и owner_initialized_at; email/password и server sessions не переносятся.
- Выбрать WebView2 mode и задокументировать требования интернета/размер. До Authenticode предупредить о возможных SmartScreen prompts.
- Настроить Windows CI и NSIS artifact.

**Выход:** чистая установка/запуск/закрытие, smoke RPC, нет требования системного Node.js, sidecar корректно останавливается перед обновлением.

### D2 — SQLite storage и схема

- Спроектировать SQLite DDL и миграционный runner; закрепить runtime Node 26.15.0.
- DB actor единолично владеет соединением. StorageAdapter не экспортирует raw Database сервисам.
- На каждом соединении проверить baseline: WAL, foreign_keys=ON, recursive_triggers=ON, busy_timeout ≥ 5000 мс, synchronous=FULL, trusted_schema=OFF, allowExtension=false и defensive mode.
- Под trusted_schema=OFF schema objects используют только встроенные innocuous функции. UDF разрешены только top-level SQL адаптера; проверки с custom functions переносятся в JS beforeCommit.
- setAuthorizer запрещает PRAGMA, ATTACH/DETACH, transaction-control, изменение схемы и загрузку расширений в service mode; миграции выполняются отдельным allowlisted path.
- Runtime guard: ровно один statement на вызов; запрет BEGIN/COMMIT/ROLLBACK/SAVEPOINT/RELEASE/END, PRAGMA, ATTACH/DETACH, VACUUM, multi-statement, INSERT OR REPLACE и UPDATE OR REPLACE. Только regex недостаточен; использовать parser/tokenizer + SQLite authorizer + статический CI guard.
- Все DML в явной write-транзакции с эксклюзивным lease; неконтролируемый autocommit отклоняется; никакого interleaving RPC внутри transaction.
- Backup/VACUUM выполняются только внутренним кодом DB actor и вне транзакции. Restore/verify — отдельное служебное соединение/временный файл с тем же PRAGMA baseline; не доступны произвольному RPC.
- Перенести DDL, CHECK, индексы, триггеры и UDF; матрица — 35 обычных + 4 deferred PostgreSQL constraint trigger objects и 13 функций.
- Переписать LATERAL, DISTINCT ON, FILTER, array_agg, JSONB, ANY, ILIKE/casefold, citext и другие несовместимые конструкции. Для кириллицы — проверенный casefold top-level UDF или нормализованные колонки.
- Перенести packages/db/tests/integrity.test.ts и migrations.test.ts либо зафиксировать актуальные аналоги. Добавить SQL-guard на forbidden PostgreSQL syntax/raw SQL outside adapter.
- Перед каждой schema migration создавать backup и проверять restore/integrity_check.

**Выход:** все инварианты проходят SQLite tests; каждый bypass test блокируется/откатывается; restore проходит в чистом каталоге.

### D3 — Перенос реализованных доменных модулей

Каждый модуль переносится отдельным PR с SQL-планом, parity-тестами и runtime tests. Переносится только реально существующий код packages/core:

1. sources и validators;
2. guides, snapshots, immutable versions;
3. claims/evidence и review history;
4. imports и идемпотентность;
5. quests и dialogues;
6. items;
7. monitoring и локальный scheduler;
8. backup/restore и LocalBlobStore — в согласованной ответственности с D4.

auth переносится только как локальный owner bootstrap/access model; существующие email/password, Argon2id и серверные sessions не переносятся. packages/core/src/scripts/bootstrap-owner.ts не переносится как есть: он привязан к старой accounts/Argon2id модели и заменяется локальным bootstrap из D1. Другие scripts переносятся только после отдельного аудита каждого скрипта.

Отдельных реализованных rewards, characters или map core-модулей нет. Таблицы и заглушки не являются реализованной функцией; они относятся к будущей разработке D5b. SQL из Next.js server pages (включая LATERAL в dialogues/quests) переносится в core/RPC, не копируется в React UI.

**Выход:** перенесённые сценарии проходят SQLite unit/integration parity tests; запрещённые PG-конструкции отсутствуют.

### D4 — Локальные файлы и подписанные content packs

- Заменить S3 на LocalBlobStore с атомарной записью.
- Разделить user.db, immutable content packs, media и backups.
- Пакет включает packVersion, minAppVersion, schema version, file list и SHA-256; обязательна Ed25519/minisign подпись с отдельным ключом. Публичный ключ встроен в приложение.
- Проверять подпись, хеши, совместимость, anti-rollback до активации. Процедура ротации ключа и утраты приватного ключа документирована.
- Распаковка только в staging; запрет absolute paths, ../, symlink; лимиты количества файлов, каждого файла, общего распакованного объёма и compression ratio.
- Атомарно менять active pack pointer после полной проверки. При ошибке старая версия остаётся активной.
- Rollback не откатывает user.db/прогресс. Если активный pack не содержит entity ID из пользовательского прогресса, сохранять ссылку и отображать unavailable/archived placeholder; не удалять и не переназначать автоматически.
- Сохранять лицензии, автора и атрибуцию map_sources; S3 object key заменяется локальным blob. manual_owner_observation не опрашивается автоматически.

**Выход:** офлайн-контент доступен; подпись/лимиты/совместимость проверяются до активации; zip-slip/zip-bomb tests проходят; rollback не затрагивает прогресс.

### D5 — UI и функциональные сценарии

**D5a — desktop parity существующих функций**

- Перенести уже реализованные сценарии Next.js на React/Vite SPA.
- UI вызывает только типизированный RPC, без shell/SQL доступа.
- Перенести каталог гайдов, snapshots, claims/review, imports, quests/dialogues, items, monitoring/settings и прочие фактически реализованные сценарии.
- Вынести SQL из server pages в core/RPC.
- Пирамида тестов: unit/domain; SQLite integration/invariants; RPC contract/concurrency; React component/a11y; Tauri E2E на Windows через tauri-driver/WebDriver. Если выбран эквивалент, он должен быть назван в D1, иметь автоматический запуск на Windows и покрывать реальное Tauri window + RPC lifecycle. Next.js Playwright/PostgreSQL tests не засчитываются как Tauri E2E.
- Сохранить offline сценарии, доступность клавиатуры и обработку ошибок.

**D5b — новая продуктовая разработка**

- Профили персонажей, раздельный прогресс и чек-листы.
- Карта, тайники и маркеры.
- Центр наград и другие функции из будущих продуктовых этапов.
- Каждый блок получает отдельные требования, задачи, игровые источники и тесты. Новые функции не включаются в migration parity до реализации.

**Выход:** D5a имеет доказанную parity; D5b живёт отдельным roadmap и не блокирует миграцию уже работающих функций.

### D6 — Бэкапы, обновления и релизы

- Ежедневный SQLite online backup + media backup; перед миграцией схемы/обновлением — дополнительный backup.
- Сохранять RPO ≤ 24 ч и RTO ≤ 2 ч; стартовая ротация 7 daily + 4 weekly; еженедельный restore verification; ручной экспорт во внешнюю папку/носитель.
- App updater и content pack имеют независимые подписи/ключи. Private updater key хранится только в GitHub Secrets; ротация/восстановление ключа документированы.
- Проверить N→N+1 и N→N+2, shutdown sidecar/Job Object/WAL checkpoint, замену sidecar.exe, повторный запуск и сохранность user.db/media.
- Проверить content rollback при наличии пользовательского прогресса и entity IDs, отсутствующих в старом пакете.
- Windows x64 CI на windows-latest собирает NSIS setup.exe; чистая Windows VM остаётся отдельным доказательством.
- Uninstall не удаляет %LOCALAPPDATA% без явного согласия.

**Выход:** воспроизводимая установка/обновление, подписи проверяются, backup восстанавливается, пользовательские данные сохраняются.

### D7 — Завершение перехода и legacy

- Вести parity-матрицу: функция → web status → desktop status → тест/доказательство/PR.
- Проверить новый и существующий профиль, персонажей (после D5b), повреждённый/устаревший пакет, rollback, offline, аварийный sidecar и восстановление backup.
- Переносить реальные данные только при необходимости: dry-run, backup, отчёт переноса/пропуска и ручная сверка.
- После подтверждённой D5a parity и отдельного решения по D5b рассмотреть судьбу apps/web, PostgreSQL, pg-boss, S3, Docker Compose и legacy deploy CI.
- Удаление каждого legacy-компонента — отдельный PR после доказательства его замены.
- Обновить PROJECT_BRIEF, ARCHITECTURE, DATA_MODEL, TASKS, ROADMAP, PROJECT_STATUS и AI_HANDOFF.

**Выход:** основной продукт — Windows desktop utility; все существующие функции имеют parity; legacy удаляется только после доказательства замены.

## Общие контрольные инварианты

- Append-only revisions: UPDATE/DELETE/REPLACE обходы запрещены и протестированы.
- Published snapshots immutable и указывают точные pinned revisions.
- beforeCommit запускается до COMMIT в той же транзакции; ошибка даёт полный ROLLBACK.
- Все DML проходят DB actor/StorageAdapter; autocommit и interleaving не обходят проверки.
- manual_owner_observation и EXBO seed защищены; ручное наблюдение не включено в polling.
- Evidence-gated recommendations не обходят review/confidence gates.
- Quest dependency graph не принимает циклы.
- User progress и choices не смешиваются между персонажами; rollback content не теряет ссылки и прогресс.
- Импорт идемпотентен.
- Подпись, anti-rollback и path/size limits проверяются до активации контент-пака.
- Обновления не удаляют пользовательскую БД, media и backups.
- После crash sidecar БД проходит integrity_check; частично зафиксированной транзакции нет.

## Организация работы

- **ChatGPT:** архитектура, декомпозиция, независимый review PoC, проверка схемы/SQL/инвариантов, контроль CI и документации.
- **QwenWork:** реализация только D0 PoC после Gate A; отдельные ветка и Draft PR, воспроизводимые тесты и результаты. D1+ разрешены лишь после Gate B.
- **Владелец:** Gate A выдан; Gate B принимается только после полного отчёта и независимого ревью. PR остаются открытыми до независимой проверки; merge выполняется только в согласованном процессе.

## Текущее состояние

- main: `d3922f51d262af8c3a24c662dcdf9e5b4a0758a4` (не изменялся desktop-экспериментом).
- Gate A: одобрен владельцем 2026-12-29; разрешён только изолированный D0 PoC.
- Gate B: не выдан; ADR-0035 остаётся `proposed`.
- PR #46: T-306, Draft, открыт и не объединён; его Next.js страницы не являются конечной desktop-реализацией.
- PR #50: документационный Draft, открыт и не объединён.
- **D0a — реализован и проверен в PR #51** (`spike/d0a-tauri-sidecar-sqlite`, HEAD `18fe8a68458e65232516becba36e5cbe16957fdb`): sidecar — 47/47 тестов; Rust — 4/4; Windows Tauri build без bundle — успешен; PR workflow #56 и repository CI #456 — success (11/11). Артефакты проверены: `d0a-desktop-windows` (2 784 915 bytes) и `d0a-sidecar-logs` (3 848 bytes).
- **D0a не является установщиком и не закрывает D0:** `bundle.active=false`, Node.js пока разрешается через `PATH`, test-only RPC методы остаются в PoC. NSIS `setup.exe`, bundled Node.js, clean Windows install, updater N→N+1, backup/restore и измерения D0b ещё не подтверждены.
- **D0b — следующая часть этапа D0; реализация ещё не начата.** Для неё нужна отдельная ветка и отдельный Draft PR поверх проверенного D0a. Идентификатор этапа — именно `D0b`, не `T-307`: в `docs/TASKS.md` номер T-307 уже зарезервирован для матрицы `choice_consequence_revisions` (тип последствия ↔ целевая ревизия).
- Продуктовый перенос в `apps/*` / `packages/*`, изменение схемы `main` и удаление legacy не начинались и до отдельного Gate B запрещены.
