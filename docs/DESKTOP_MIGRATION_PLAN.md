# План миграции STALCRAFT Companion в Windows Desktop Utility

**Статус:** проект плана; зависит от утверждения ADR-0035 и успешного PoC.  
**Целевая поставка:** один NSIS setup.exe из GitHub Releases; локальная работа, без установки Node.js/PostgreSQL/Docker пользователем и без платного хостинга.

## Принципы

1. Не переписывать приложение целиком одним большим PR.
2. Сначала доказать запуск sidecar, транзакционную целостность и установку на чистой Windows 11.
3. Переносить существующую доменную логику и тесты по модулям; SQL/DDL переносить явно, а не считать PostgreSQL-диалект совместимым с SQLite.
4. Не удалять существующий веб-код, PostgreSQL-схему и миграции до того, как их desktop-замены покрыты тестами.
5. Обновления приложения и контента не должны перезаписывать профили, прогресс, настройки и локальные пользовательские файлы.
6. Любое игровое утверждение сохраняет источник и уровень достоверности; игровые данные не выдумываются. manual_owner_observation не опрашивается автоматически.

## Этапы и критерии выхода

### D0 — Архитектурное решение и PoC

- Получить явное решение владельца по ADR-0035.
- Создать изолированный Tauri 2 + React/Vite + Node sidecar стенд.
- Проверить JSONL RPC, readiness, таймауты, restart/close и ограничения прав frontend.
- Перенести небольшой guides-срез в SQLite через собственный storage adapter.
- Проверить SQLite triggers, commit-hook, rollback, WAL, backup/restore.
- Собрать NSIS установщик и проверить на чистой Windows 11 без Node/PG/Docker.

**Выход:** все PoC acceptance criteria из ADR-0035 подтверждены журналами CI и воспроизводимыми командами. До этого массовая миграция не начинается.

### D1 — Основа desktop-приложения

- Создать desktop workspace с Tauri 2, React/TypeScript/Vite и Rust-командами.
- Реализовать sidecar lifecycle и строгий JSONL RPC-протокол.
- Установить single-instance поведение, безопасные логи, crash recovery и shutdown.
- Определить структуру %LOCALAPPDATA%\\StalcraftCompanion\\ и правила миграции пользовательских данных.
- Настроить Windows CI для development build и NSIS artifact.

**Выход:** чистая Windows установка/запуск/закрытие, smoke RPC и отсутствие необходимости системного Node.js.

### D2 — SQLite storage и схема

- Спроектировать SQLite DDL и миграционный runner.
- Ввести SqlitePool/StorageAdapter с единым путём чтения и транзакционной записи.
- Портировать constraints, indexes, triggers и UDF; разделить автоматический перенос SQL и ручные переписывания.
- Реализовать BEGIN IMMEDIATE, сериализацию writer, beforeCommit проверки и rollback.
- Портировать PG integrity matrix и все тесты критичных инвариантов.
- Добавить миграционный аудит, версию схемы и безопасную резервную копию до обновления схемы.

**Выход:** тесты всех инвариантов зелёные; запрещённые записи откатываются целиком; SQLite restore проходит на чистом каталоге.

### D3 — Перенос доменных модулей

Порядок переноса определяется зависимостями и наличием тестов:

1. sources и общие validators;
2. guides, snapshots, immutable versions;
3. claims/evidence и review history;
4. imports и идемпотентность;
5. quests/dialogues/scripts и cycle guard;
6. items/rewards;
7. monitoring и локальный scheduler;
8. backup/restore.

Каждый модуль переносится отдельным PR с SQL-планом, parity-тестами и проверкой того, что существующая бизнес-логика не изменилась.

**Выход:** доменные сценарии проходят SQLite unit/integration tests; не осталось незадокументированных PostgreSQL-запросов в перенесённом модуле.

### D4 — Локальные файлы и пакеты контента

- Заменить S3 на LocalBlobStore и атомарную запись файлов.
- Ввести версионированные пакеты гайдов/источников, манифесты и контрольные суммы.
- Разделить пользовательские данные и неизменяемые пакеты контента.
- Обеспечить безопасное переключение активного пакета и откат предыдущей версии.
- Перенести медиа так, чтобы приложение не удаляло пользовательские файлы при обновлении.
- Оставить мониторинг источников локальным и настраиваемым; manual_owner_observation никогда не опрашивать.

**Выход:** приложение открывает сохранённый контент офлайн; целостность пакета проверяется до активации; rollback не затрагивает прогресс.

### D5 — Desktop UI и функциональные сценарии

- Перенести сценарии интерфейса с Next.js на React/Vite SPA.
- Подключить UI только к типизированным RPC-методам; не открывать прямой shell/SQL доступ.
- В первую очередь реализовать оболочку и локальный owner-gate, затем каталог гайдов, просмотр версий, поиск, профили персонажей и прогресс.
- Карты, тайники, награды и расширенные инструменты добавлять по функциональной матрице и проверенным источникам.
- Сохранять состояния загрузки/ошибок и доступность клавиатуры.

**Выход:** все функции, объявленные в MVP, имеют desktop-сценарии и автоматические тесты; прогресс раздельный по персонажам.

### D6 — Резервные копии, обновления и релизы

- Реализовать SQLite online backup, backup media, manifest, SHA-256 и проверку восстановления.
- Настроить GitHub Releases и Tauri updater с проверкой подписи.
- Хранить private signing key только в GitHub Secrets; предусмотреть ротацию и резервную копию ключа по безопасной процедуре.
- Публиковать контентные пакеты отдельно от приложения с независимой проверкой подписи/хеша.
- Проверить обновление поверх предыдущей версии, rollback контента и сохранение пользовательских данных.
- Настроить Windows x64 сборку на windows-latest и выпуск NSIS setup.exe.

**Выход:** воспроизводимая установка и обновление из Releases; все ключи и секреты отсутствуют в репозитории; backup можно восстановить.

### D7 — Полный переход и очистка legacy

- Сверить функциональную матрицу web-версии и desktop-версии.
- Проверить сценарии с чистым профилем, существующим профилем, несколькими персонажами, повреждённым пакетом и недоступной сетью.
- Перенести необходимые данные/контент, если это требуется, с dry-run, backup и отчётом.
- Только после подтверждённого desktop parity решить судьбу apps/web, PostgreSQL, pg-boss, S3, Docker Compose и прежнего deploy CI.
- Обновить PROJECT_BRIEF, ARCHITECTURE, DATA_MODEL, TASKS, ROADMAP, PROJECT_STATUS и AI_HANDOFF.

**Выход:** основной продукт — устанавливаемая Windows-утилита; старые серверные компоненты либо удалены отдельными проверенными PR, либо явно сохранены как инструменты миграции/разработки.

## Контрольные инварианты для каждого этапа

- Append-only revisions: UPDATE/DELETE запрещены.
- Published guide snapshots immutable и ссылаются на точные pinned revisions.
- manual_owner_observation и EXBO seed защищены; ручное наблюдение не включается в polling.
- Evidence-gated recommendations не могут обходить review/confidence gates.
- Quest dependency graph не принимает циклы.
- User progress и choices не смешиваются между персонажами.
- Импорт идемпотентен и не создаёт дубликаты при повторе.
- Обновление приложения/контент-пака не удаляет пользовательскую БД, медиа и резервные копии.
- Любая ошибка commit-hook откатывает всю write-транзакцию.

## Организация работы

- **ChatGPT:** архитектура, декомпозиция, независимый разбор PR, проверка схемы/SQL/инвариантов, контроль CI и документации.
- **QwenWork:** реализация отдельных этапов в отдельных ветках и PR, воспроизводимые тесты и отчёты.
- **Владелец:** утверждение ADR и продуктовых развилок; PR остаются открытыми до независимого ревью. Ни один PR не объединяется без предусмотренного процесса и проверки CI.

## Текущее состояние

- main: d3922f51d262af8c3a24c662dcdf9e5b4a0758a4.
- PR #46: T-306, Draft, открыт и не объединён; его веб-страницы не считаются конечной desktop-реализацией.
- PR #50: документационный Draft, не объединён; текущий head после ревью-правок — 70124be74e3cddf70052380fcf24d08f899100c7. CI #421 (11/11 success) относится только к исходному head c55bd10; run для текущего head пока не обнаружен, поэтому новые правки ожидают CI-проверки.
- Desktop implementation: не начата; сначала требуется решение по ADR-0035 и PoC D0.


## Нормативные уточнения по независимому ревью PR #50

Этот раздел имеет приоритет над любыми более ранними формулировками плана, которые расходятся с ним. Gate A и Gate B не считаются выданными автоматически.

### Gate A / Gate B

- До Gate A разрешены только документация и ревью. Gate A — явное одобрение владельцем направления D и предложенной локальной модели доступа плюс отдельное разрешение на изолированный D0 PoC; это не разрешение на перенос продуктового кода.
- Gate B — отдельное принятие ADR-0035 после полного успешного D0. Только после Gate B начинаются D1+ и перенос продуктовых модулей.

### Общие инженерные обязательства

- Node sidecar для PoC закрепляется на 26.15.0. node:sqlite и better-sqlite3 синхронны; лучшее решение по RC/упаковке выбирается отдельно от решения по event-loop blocking.
- Главный поток sidecar занимается JSONL/stdin/stdout IPC и heartbeat. SQLite connection принадлежит отдельному worker_threads DB actor с сериализованной очередью, backpressure и exclusive transaction lease.
- На каждом SQLite соединении: WAL, foreign_keys=ON, recursive_triggers=ON, busy_timeout ≥ 5000 мс (старт), synchronous=FULL до отдельного решения, trusted_schema=OFF после проверки UDF. Запретить REPLACE/INSERT OR REPLACE, ATTACH, writable_schema и PRAGMA, отключающие целостность.
- Все DML проходит через StorageAdapter. Мутация вне явной транзакции отклоняется или оборачивается в транзакцию с тем же beforeCommit. Commit-hook выполняется до COMMIT на том же соединении; ошибка означает ROLLBACK. Interleaving RPC и вложенные transaction lease запрещены.
- Тестировать все обходы: autocommit DML, recursive_triggers=OFF/REPLACE, опасные PRAGMA/ATTACH, параллельные RPC на одном соединении, kill sidecar mid-transaction и восстановление integrity_check.
- Поиск по кириллице не должен полагаться на SQLite lower()/LIKE; casefold-UDF или нормализованные поля покрываются тестами.
- Heartbeat при backup/import: p95 ≤ 100 мс, максимум ≤ 500 мс; 32 параллельных RPC, message limit 4 MiB, bounded queue/backpressure, restart после kill ≤ 10 с. Ready — только после завершения миграций. Холодный запуск измеряется до первого успешного RPC на фиксированной машине и целится в ≤ 2 с.
- Clean Windows подтверждается отдельной Windows 11 x64 VM/Sandbox, не windows-latest: протокол проверки where node, служб PostgreSQL и Docker, SHA-256 installer и транскрипт. windows-latest подтверждает только сборку/тесты.
- Перед заменой sidecar updater закрывает приём RPC, завершает/откатывает transaction, ждёт DB actor, делает WAL checkpoint, закрывает DB и дожидается завершения child process/Job Object; тест N→N+1 должен реально заменить sidecar.exe на Windows.

### Локальный доступ, user data и контент

- Предлагаемая v1-модель: один локальный owner bootstrap внутри приложения, без email/password, Argon2id, server sessions, cookies, CSRF и rate-limit; Windows account + NTFS ACL — граница доступа. user.db не зашифрован приложением; UI owner-gate не защищает файл от процессов того же Windows-пользователя. Это требует Gate A.
- user.db содержит пользовательские профили/настройки/прогресс и указатель activePackVersion. Immutable контент находится отдельно в content/packs/<packVersion>; media и backups — отдельные каталоги. Rollback пакета не восстанавливает старую user.db и не затрагивает прогресс/медиа.
- Каждый контент-пакет имеет packVersion, minAppVersion, список файлов, SHA-256 и обязательную Ed25519/minisign подпись отдельным ключом; публичный ключ встроен в приложение. Проверить подпись/хеш/совместимость/anti-rollback до активации. Реализовать ротацию ключей и документировать последствия потери приватного ключа.
- Распаковка только в staging; запрет абсолютных путей, ../ и symlink; лимиты на число файлов, размер файлов, общий распакованный объём и коэффициент сжатия; активация атомарна, при отказе активен старый пакет.
- Backup: сохранить RPO ≤ 24 ч и RTO ≤ 2 ч; ежедневная копия при использовании и перед миграцией схемы/обновлением; стартовая ротация 7 daily + 4 weekly; еженедельный restore verification; ручной экспорт во внешнюю папку/носитель. Копия на том же диске не заменяет внешнюю.
- WebView2 downloadBootstrapper может требовать интернет, если runtime отсутствует; offlineInstaller увеличивает размер. D0 фиксирует выбор и размер. До Authenticode документировать возможное предупреждение SmartScreen. Uninstall не удаляет %LOCALAPPDATA% без согласия.

### Уточнённый объём D0–D7

- **D0:** только после Gate A; PoC включает guides workflow, DB actor, trigger/commit-hook, все обходные тесты, kill mid-transaction, integrity_check, backup/import heartbeat, packaging запасного драйвера, чистую Windows VM, WebView2 и updater N→N+1.
- **D1:** lifecycle/Job Object/single-instance/graceful shutdown, безопасные каталоги, RPC-контракт и тестовый контур; тест реальной замены sidecar при updater.
- **D2:** полный SQLite baseline, запрет опасных SQL/PRAGMA, transaction lease, autocommit guard, SQL-guard и Unicode casefold. Переносить матрицу packages/db/tests/integrity.test.ts и migrations.test.ts либо документировать актуальные аналоги; проверять все 35 обычных + 4 deferred PG trigger objects и 13 уникальных функций.
- **D3:** переносить только реально реализованные core modules: auth, claims, dialogues, guides, imports, items, monitoring, quests, scripts, sources. Отдельного реализованного rewards/characters/map core-модуля нет; таблицы/заглушки не означают готовую функцию. rewards вынести из migration parity в новую разработку. SQL из apps/web server pages переносится в core/RPC, не копируется в React.
- **D4:** immutable content packs отдельно от user.db, подпись/anti-rollback/лимиты архива/atomic activation; сохранять map_sources attribution/licensing при замене S3 на локальные blobs.
- **D5a:** parity только уже реализованных функций и сценариев; новая разработка персонажей/прогресса/карты/наград — D5b с отдельными требованиями и задачами. Тестовая пирамида: unit/domain, SQLite integration, RPC contract/concurrency, React component/a11y, Tauri E2E на Windows через tauri-driver/WebDriver или обоснованный эквивалент. Существующий Next.js Playwright не считается Tauri E2E.
- **D6:** единая ответственность за backup implementation (D2/D3) и release policy/restore verification (D6); независимые подписи updater и контента; sidecar shutdown до update.
- **D7:** обязательная parity-матрица функция → web status → desktop status → тест/доказательство; legacy удаляется только отдельными PR после подтверждённого parity.

### Исправления фактического объёма

В текущем audit modules list не содержит rewards, characters или map как реализованных packages/core модулей. Не записывать D5 как «все функции MVP», если часть функций пока существует только в схеме/заглушках. Завершение desktop migration измеряется parity уже реализованного, а не недоказанным выполнением будущих продуктовых этапов.
