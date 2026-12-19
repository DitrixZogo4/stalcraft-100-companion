import { describe, expect, it } from "vitest";
import { assertRestoreTargetAllowed, deriveMaintenanceUrl } from "../../src/backup-db.ts";
import { PermanentBackupError } from "../../src/backup-errors.ts";

describe("backup restore safety guards", () => {
  it("derives the maintenance URL on the same server/credentials with database postgres", () => {
    expect(
      deriveMaintenanceUrl("postgresql://postgres:s3cret@127.0.0.1:55432/stalcraft_test", null),
    ).toBe("postgresql://postgres:s3cret@127.0.0.1:55432/postgres");
    expect(
      deriveMaintenanceUrl(
        "postgresql://postgres@127.0.0.1:55432/stalcraft_test",
        "postgresql://maintenance@127.0.0.1:55432/postgres",
      ),
    ).toBe("postgresql://maintenance@127.0.0.1:55432/postgres");
  });

  it("accepts only freshly generated temporary restore database names", () => {
    expect(() =>
      assertRestoreTargetAllowed("stalcraft_restore_0123456789ab", "stalcraft_test"),
    ).not.toThrow();

    for (const unsafe of [
      "stalcraft_test",
      "postgres",
      "stalcraft_restore_",
      "stalcraft_restore_0123456789a",
      "stalcraft_restore_0123456789abc",
      "stalcraft_restore_0123456789ag",
      "public",
      'stalcraft_restore_0123456789ab"; DROP DATABASE stalcraft_test; --',
    ]) {
      let caught: unknown;
      try {
        assertRestoreTargetAllowed(unsafe, "stalcraft_test");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PermanentBackupError);
      expect((caught as PermanentBackupError).code).toBe("unsafe_restore_target");
    }
  });

  it("refuses to restore a backup over the source database even if it matched the pattern", () => {
    const tempName = "stalcraft_restore_0123456789ab";
    let caught: unknown;
    try {
      assertRestoreTargetAllowed(tempName, tempName);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermanentBackupError);
    expect((caught as PermanentBackupError).code).toBe("unsafe_restore_target");
    expect((caught as Error).message).toContain("source database");
  });
});
