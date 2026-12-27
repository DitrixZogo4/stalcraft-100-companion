-- Register EXBO's public STALZONE Items Database as an official, inactive source.
-- The monitored URL is GitHub's commit metadata endpoint, not game servers or
-- the game client. No monitor_jobs or snapshots are created by this migration.
INSERT INTO "sources" (
  "code", "title", "url", "source_type", "tier", "license_note",
  "fetch_config", "is_active", "created_at", "updated_at"
)
VALUES (
  'stalzone_item_database_github',
  'EXBO: база предметов STALZONE (GitHub)',
  'https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main',
  'official_site',
  0,
  'Официальная база EXBO; репозиторий распространяется под Apache-2.0. Документация EXBO разрешает получение через GitHub API и встраивание иконок. При импорте сохранять LICENSE/атрибуцию и pin upstream commit SHA; источник не подтверждает наличие квестов/диалогов.',
  '{"adapter":"http","timeoutMs":15000,"maxResponseBytes":1048576,"maxRedirects":2,"rateLimitPerMinute":1}'::jsonb,
  false,
  now(),
  now()
)
ON CONFLICT ("code") DO NOTHING;
