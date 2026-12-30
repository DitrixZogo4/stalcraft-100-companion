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

**Выход D0:** D0a и D0b реализованы и проверены в PR #51/#52; сравнения упаковки/драйверов и heartbeat импорта закрыты в PR #53. Протокол чистой Windows 11 VM/Sandbox остаётся **BLOCKED / NOT VERIFIED**, поэтому D0 не объявлен полностью завершённым, а Gate B не выдан. Gate B рассматривается только после независимого ревью и отдельного решения владельца. Hosted windows-latest подтверждает сборку/тесты, но не заменяет чистую Windows VM.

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

- main: `d3922f51d262af8c3a24c662dcdf9e5b4a0758a4` (не изменялся).
- Gate A: одобрен владельцем 2026-12-29; разрешён только изолированный D0 PoC.
- Gate B: **не выдан**; ADR-0035 остаётся `proposed`.
- PR #46: T-306, Draft, открыт и не объединён; его Next.js страницы не являются конечной desktop-реализацией.
- PR #50: документационный Draft, открыт и не объединён. Актуальные проверки нужно оценивать только по текущему head PR; завершённые CI runs предыдущих коммитов не подтверждают последние изменения.
- **PR #51 — D0a реализован и проверен:** ветка `spike/d0a-tauri-sidecar-sqlite`, HEAD `18fe8a68458e65232516becba36e5cbe16957fdb`; 47 sidecar-тестов, 4 Rust-теста, Windows Tauri build; workflow #56 и repository CI #456 — success (11/11). Артефакты `d0a-desktop-windows` (2 784 915 bytes) и `d0a-sidecar-logs` (3 848 bytes).
- **PR #52 — D0b реализован и проверен:** ветка `spike/d0b-windows-installer`, финальный HEAD `8687d6e3c1f34d9818bdb159f70d38c71fbaba11`, кодовый HEAD `85a8b5b1d7b7bcd7ea18e53902b82ec45682d689`. D0b workflow: push run #16 `52613507063` и PR run #17 `52613515150` — success (26/26 steps каждый), docs HEAD `8687d6e`: push run #18 `52616403817` и PR run #19 `52616413453` — success (26/26). Артефакт `d0b-windows-artifacts` ID `18185265007` (94 325 071 bytes): NSIS setup N=0.1.0 31 441 670 B (29.99 MiB), SHA-256 `0be9e531ad6f134a22bafc87146402c9ea43fcb201fc97296c760fc0eeab2319`. Node 65/65, Rust 13/13; installer E2E 11/11, backup/restore 6/6, updater 5/5; strict shutdown ACK (48 негативных кейсов, 49 отказных сценариев updater control path, install closure не вызывается); реальный production Node ACK проходит Rust-валидатор. Production signing — BLOCKED (использовался эфемерный CI test key), Authenticode — BLOCKED.
- **PR #53 — D0 acceptance closure:** ветка `spike/d0-acceptance-closure`, финальный HEAD `302853a5b4e82180ffa38d99f7ef998586216ed9`, базовый кодовый коммит `9f67217f7bf88c86bb57189ed075f3d684f5600b`. D0 Acceptance Closure на финальном HEAD: push run #3 `52623344942` и PR run #4 `52623354789` — success (1 Windows job, 14 of 14 actual workflow steps successful в каждом run); артефакт `d0-acceptance-artifacts` ID `18187252451` (19 123 bytes, digest `sha256:04279f1bfd608d3fff6a9c8edb3c518179478be6f226e1d52656d0f8be060f7a`), 24 файла в ZIP, 23/23 `SHA256SUMS.txt` entries проверены. Подробные отчёты и методология — `experiments/d0-desktop-poc/acceptance/ACCEPTANCE_RESULTS.md` и `acceptance/README.md` в PR #53.
- **D1 не начат; продуктовый перенос (`apps/*`, `packages/*`) не начат; legacy web/PostgreSQL/S3/pg-boss не удалялись.**

### D0 acceptance criteria — фактический статус (2026-12-29)

| Критерий                                                                    | Статус                                                     | Фактическое подтверждение                                                                                                                                                                                    |
| --------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D0a: вертикальный срез, JSONL IPC, DB actor, lease, guards, rollback/bypass | **PASS**                                                   | PR #51 + D0b Node/Rust suites; immutable patterns, crash recovery                                                                                                                                            |
| D0b: NSIS installer ≤ 60 MiB                                                | **PASS**                                                   | 29.99 MiB N=0.1.0, D0b run #16, artifact `18185265007`                                                                                                                                                       |
| Bundled official Node 26.15.0, no system Node                               | **PASS**                                                   | `node.exe` SHA-256 `0f5adbd4…`, bundled-node + clean-PATH E2E                                                                                                                                                |
| Hardened shutdown + strict ACK schema + fail-closed updater                 | **PASS**                                                   | PR #52 runs #16/#17; 48 invalid ACK cases, 49 updater control failures, 0 install calls                                                                                                                      |
| Backup/restore, WAL, crash/kill, restart                                    | **PASS**                                                   | D0b run #16: backup/restore 6/6, installer E2E 11/11, Rust production bundle                                                                                                                                 |
| Updater N→N+1, tampered signature, downgrade                                | **PASS**                                                   | D0b run #16 updater 5/5 (ephemeral test key); production signing remains BLOCKED                                                                                                                             |
| Packaging comparison: Node SEA / pkg-compatible / node.exe + resources      | **PASS** (сравнение выполнено; текущая упаковка сохранена) | PR #53 run #3, artifact `18187252451`                                                                                                                                                                        |
| SQLite drivers: `node:sqlite` vs `better-sqlite3 13.2.0`                    | **PASS** (сравнение выполнено; текущий драйвер сохранён)   | PR #53 run #3, `sqlite-driver-comparison.json/csv`                                                                                                                                                           |
| Heartbeat при backup/export/verify/restore                                  | **PASS**                                                   | D0b run #16: p95 0.449 ms, max 0.472 ms (23 samples)                                                                                                                                                         |
| Heartbeat при тестовом импорте/парсинге                                     | **PASS**                                                   | PR #53 run #3: p95 0.750 ms, max 2.090 ms, 84 samples; 0 loss/dup, integrity ok                                                                                                                              |
| Cold start ≤ 2,0 с (hosted reference)                                       | **PASS** (hosted only)                                     | D0b run #16: median 285.9 ms, p95 346.1 ms (30 samples)                                                                                                                                                      |
| Load 32 clients (24R+8W), 100 guides/500 versions                           | **PASS**                                                   | D0b run #16: read p95 317.6 ms, write p95 310.3 ms, 0 lost/duplicated                                                                                                                                        |
| **Clean Windows 11 x64 VM/Sandbox protocol**                                | **BLOCKED / NOT VERIFIED**                                 | нет доступной чистой VM/Sandbox; хост — Windows Home edition, non-admin, `WindowsSandbox.exe` отсутствует, VM не настроена; system features не включались. Runbook: `acceptance/CLEAN_WINDOWS_VM_RUNBOOK.md` |
| WebView2 absence + embedded bootstrapper behavior                           | **NOT VERIFIED**                                           | runner имеет WebView2 158.0.4370.61; отсутствие runtime не проверено                                                                                                                                         |
| Interactive GUI flows                                                       | **NOT VERIFIED**                                           | автоматизация через `--headless` RPC + короткий windowed smoke                                                                                                                                               |
| Production update signing                                                   | **BLOCKED** (release blocker)                              | приватного ключа нет в repo/CI; N→N+1 проверен только эфемерным test key                                                                                                                                     |
| Authenticode code signing                                                   | **BLOCKED** (release blocker)                              | сертификат/signing service не настроены                                                                                                                                                                      |
| **D0 полностью / Gate B**                                                   | **НЕ ЗАВЕРШЁН**                                            | clean-VM критерий блокирует полный PASS; Gate B не выдан, ADR-0035 `proposed`                                                                                                                                |

### Сравнительные испытания PR #53 (факты)

- **Упаковка (Windows x64, Node 26.15.0, 15 cold-start samples):**
  - `node.exe + resources` — build/run PASS, worker_threads PASS, `node:sqlite` 3.54.1 PASS, точный Node 26.15.0; deployed 99 948 481 B (95.32 MiB); cold wall p50/p95 121.0/127.6 ms.
  - Node SEA (`--build-sea`, без postject) — build/run PASS, worker_threads PASS (worker как SEA asset извлекается в TEMP), `node:sqlite` PASS, точный Node 26.15.0; deployed 100 090 696 B (95.45 MiB single exe); cold p50/p95 121.6/142.2 ms; ограничения: CJS main, worker asset extraction, замена всего exe.
  - `@yao-pkg/pkg@6.27.0` — функциональная сборка `node26-win-x64` PASS (worker из snapshot в TEMP), `node:sqlite` PASS; **точный target `node26.15.0-win-x64` отклонён**: `No available node version satisfies 'v26.15.0'`; фактический runtime — Node **26.15.1**; deployed 101 644 331 B (96.94 MiB); cold p50/p95 161.3/189.9 ms.
  - Вывод: D0b остаётся на `node.exe + resources`; SEA — ближайшая будущая альтернатива, pkg не проходит exact runtime pin и не даёт выигрыша; замена упаковки по одному benchmark не выполняется.
- **SQLite (одинаковые schema/seed/PRAGMA/workload; 240 read + 120 write, 0 errors, 0 lost/duplicated, integrity ok):**
  - `node:sqlite` (Node 26.15.0): read p50/p95/p99 5.338/9.430/9.445 ms; write 5.040/9.256/10.221 ms; dependency 0 B.
  - `better-sqlite3@13.2.0` (Node 26.15.0): read 7.779/11.168/11.418 ms; write 7.107/11.115/11.478 ms; package 27 782 215 B (26.50 MiB), win32-x64 native addon 2 021 888 B (ABI 147); требует real `.node` on disk/extraction. D0b остаётся на `node:sqlite`; замена не выполняется.
- **Heartbeat import/parse:** JSONL 100 guides/500 versions/6000 items (3 262 012 B, SHA-256 `073b856c…`); test-only `test.importGuidesJsonl` (не в production bundle, guard `testMethods: []`) парсит в main thread с `setImmediate` yields и пишет через реальный DB actor; 84 samples, p50 0.450 ms, p95 0.750 ms, p99/max 2.090 ms; import 1296.7 ms (parse 41.1 ms + write 1255.6 ms); guides/versions/items 100/500/6000, published 500, lost 0, duplicates 0, integrity `["ok"]`; shutdown ok.
- **Clean Windows 11 VM/Sandbox:** **BLOCKED / NOT VERIFIED**. Read-only проверка хоста: Windows Home edition (`EditionID Core`, DisplayVersion 26H2, build 26300.10253), non-admin, `WindowsSandbox.exe` отсутствует, optional feature query требует elevation, Hyper-V VM не настроена (`vmms` отсутствует, `vmcompute` stopped/manual), VirtualBox/VMware/QEMU/Docker/PostgreSQL отсутствуют; WSL не является clean Windows 11 VM и не запускался. Optional features не включались, перезагрузка не выполнялась. Hosted Windows Server 2025 **не заменяет** clean Windows 11 VM. Пошаговый runbook для владельца: `experiments/d0-desktop-poc/acceptance/CLEAN_WINDOWS_VM_RUNBOOK.md`. Без этого протокола D0 не может быть объявлен полностью пройденным и Gate B не открывается.
