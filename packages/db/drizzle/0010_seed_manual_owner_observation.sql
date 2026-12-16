-- Mandatory seed source from DATA_MODEL.md §4: the only starting row allowed in T-102.
INSERT INTO "sources" ("code", "title", "url", "source_type", "tier", "license_note", "fetch_config", "is_active", "created_at", "updated_at")
VALUES (
  'manual_owner_observation',
  'Ручное наблюдение владельца',
  'manual://owner-observation',
  'owner_observation',
  3,
  'Внутреннее наблюдение владельца; не является официальным подтверждением',
  '{"manual": true}'::jsonb,
  true,
  now(),
  now()
)
ON CONFLICT ("code") DO NOTHING;
