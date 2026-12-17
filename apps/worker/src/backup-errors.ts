/**
 * Error types for T-802 backup/restore verification.
 *
 * `PermanentBackupError` marks failures that a retry cannot fix (missing or
 * corrupted backup artifact, unsupported schema objects, missing S3 storage
 * configuration, invalid payload). Any other error (network failure, database
 * unavailable) is treated as transient and retried by pg-boss.
 */
export class PermanentBackupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PermanentBackupError";
    this.code = code;
  }
}
