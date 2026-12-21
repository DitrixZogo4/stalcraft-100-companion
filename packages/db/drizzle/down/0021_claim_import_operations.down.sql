-- Down migration for 0021_claim_import_operations.sql
-- Removes only the two idempotency tables added by 0021 (claim_import_operation_rows
-- first because it references claim_import_operations). Existing tables and
-- migrations 0000-0020 are not touched.
DROP TABLE IF EXISTS "claim_import_operation_rows";
DROP TABLE IF EXISTS "claim_import_operations";
