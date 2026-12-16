-- Down migration for 0011_auth_rate_limits.sql
DROP TABLE IF EXISTS "auth_login_attempts";
