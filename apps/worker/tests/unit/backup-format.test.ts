import { describe, expect, it } from "vitest";
import { PermanentBackupError } from "../../src/backup-errors.ts";
import {
  BACKUP_S3_PREFIX,
  DB_BACKUP_FORMAT,
  DB_BACKUP_VERSION,
  dbBackupObjectKey,
  isBackupInternalKey,
  parseDbBackup,
  parseStorageManifest,
  serializeDbBackup,
  serializeStorageManifest,
  sha256Hex,
  STORAGE_MANIFEST_FORMAT,
  STORAGE_MANIFEST_VERSION,
  storageManifestObjectKey,
  storageObjectCopyKey,
  type DbBackupDocument,
  type StorageManifestDocument,
} from "../../src/backup-format.ts";

const RUN_ID = "019a3f5e-8f7a-7b2c-9d1e-2f3a4b5c6d7e";
const STARTED_AT = new Date("2026-12-17T10:11:12.345Z");

function validDbDocument(): DbBackupDocument {
  return {
    format: DB_BACKUP_FORMAT,
    version: DB_BACKUP_VERSION,
    createdAt: STARTED_AT.toISOString(),
    serverVersion: "18.7",
    counts: {
      extensions: 1,
      enums: 35,
      tables: 2,
      functions: 0,
      constraints: 3,
      indexes: 1,
      triggers: 0,
      sequences: 0,
    },
    tables: [
      { name: "alpha", columnCount: 2, rowCount: 1, checksum: "0".repeat(32) },
      { name: "beta", columnCount: 1, rowCount: 0, checksum: "d41d8cd98f00b204e9800998ecf8427e" },
    ],
    preDataSql: ["CREATE TABLE alpha (id int);"],
    dataSql: ["INSERT INTO alpha (id) VALUES ('1');"],
    postDataSql: ["ALTER TABLE alpha ADD CONSTRAINT alpha_pk PRIMARY KEY (id);"],
  };
}

function validManifest(): StorageManifestDocument {
  return {
    format: STORAGE_MANIFEST_FORMAT,
    version: STORAGE_MANIFEST_VERSION,
    createdAt: STARTED_AT.toISOString(),
    sourceBucket: "stalcraft-snapshots",
    objects: [
      {
        key: "source-snapshots/a/1.raw",
        sizeBytes: 3,
        sha256: sha256Hex(Buffer.from("abc")),
      },
    ],
  };
}

async function expectPermanentError(
  action: () => unknown,
  code: string,
): Promise<PermanentBackupError> {
  const error = await Promise.resolve()
    .then(action)
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PermanentBackupError);
  const permanent = error as PermanentBackupError;
  expect(permanent.code).toBe(code);
  return permanent;
}

describe("backup artifact keys", () => {
  it("builds deterministic, collision-free keys under backups/", () => {
    expect(dbBackupObjectKey(RUN_ID, STARTED_AT)).toBe(
      `backups/db/2026-12-17T10-11-12-345Z-${RUN_ID}.json`,
    );
    expect(storageManifestObjectKey(RUN_ID)).toBe(`backups/storage/${RUN_ID}/manifest.json`);
    expect(storageObjectCopyKey(RUN_ID, "source-snapshots/a/1.raw")).toBe(
      `backups/storage/${RUN_ID}/objects/source-snapshots/a/1.raw`,
    );
    expect(BACKUP_S3_PREFIX).toBe("backups");
  });

  it("classifies only the backups/ prefix as internal", () => {
    expect(isBackupInternalKey("backups")).toBe(true);
    expect(isBackupInternalKey("backups/db/x.json")).toBe(true);
    expect(isBackupInternalKey("backups/storage/run/objects/k")).toBe(true);
    expect(isBackupInternalKey("backupsx/db/x.json")).toBe(false);
    expect(isBackupInternalKey("source-snapshots/a/1.raw")).toBe(false);
    expect(isBackupInternalKey("")).toBe(false);
  });
});

describe("parseDbBackup", () => {
  it("round-trips a serialized logical backup", () => {
    const document = validDbDocument();
    const parsed = parseDbBackup(serializeDbBackup(document));
    expect(parsed).toEqual(document);
  });

  it("rejects non-JSON and structurally invalid artifacts", async () => {
    await expectPermanentError(
      () => parseDbBackup(Buffer.from("{not json", "utf8")),
      "invalid_backup_artifact",
    );
    await expectPermanentError(
      () => parseDbBackup(Buffer.from("[]", "utf8")),
      "invalid_backup_artifact",
    );
    await expectPermanentError(
      () => parseDbBackup(Buffer.from(JSON.stringify({ format: "other", version: 1 }), "utf8")),
      "unsupported_backup_artifact",
    );
    await expectPermanentError(
      () =>
        parseDbBackup(Buffer.from(JSON.stringify({ ...validDbDocument(), version: 2 }), "utf8")),
      "unsupported_backup_artifact",
    );
    const noCreatedAt = { ...validDbDocument(), createdAt: undefined };
    await expectPermanentError(
      () => parseDbBackup(Buffer.from(JSON.stringify(noCreatedAt), "utf8")),
      "invalid_backup_artifact",
    );
    const badCounts = { ...validDbDocument(), counts: { ...validDbDocument().counts, tables: -1 } };
    await expectPermanentError(
      () => parseDbBackup(Buffer.from(JSON.stringify(badCounts), "utf8")),
      "invalid_backup_artifact",
    );
    const countMismatch = {
      ...validDbDocument(),
      counts: { ...validDbDocument().counts, tables: 3 },
    };
    await expectPermanentError(
      () => parseDbBackup(Buffer.from(JSON.stringify(countMismatch), "utf8")),
      "invalid_backup_artifact",
    );
    const badChecksum = {
      ...validDbDocument(),
      tables: [{ ...validDbDocument().tables[0]!, checksum: "not-a-checksum" }],
      counts: { ...validDbDocument().counts, tables: 1 },
    };
    await expectPermanentError(
      () => parseDbBackup(Buffer.from(JSON.stringify(badChecksum), "utf8")),
      "invalid_backup_artifact",
    );
    const badSql = { ...validDbDocument(), dataSql: "INSERT" };
    await expectPermanentError(
      () => parseDbBackup(Buffer.from(JSON.stringify(badSql), "utf8")),
      "invalid_backup_artifact",
    );
  });
});

describe("parseStorageManifest", () => {
  it("round-trips a serialized storage manifest", () => {
    const manifest = validManifest();
    expect(parseStorageManifest(serializeStorageManifest(manifest))).toEqual(manifest);
  });

  it("rejects corrupted manifests, internal keys, duplicates and bad digests", async () => {
    await expectPermanentError(
      () => parseStorageManifest(Buffer.from("not json", "utf8")),
      "invalid_backup_artifact",
    );
    await expectPermanentError(
      () =>
        parseStorageManifest(
          Buffer.from(JSON.stringify({ ...validManifest(), version: 99 }), "utf8"),
        ),
      "unsupported_backup_artifact",
    );
    const internalKey = {
      ...validManifest(),
      objects: [{ key: "backups/db/x.json", sizeBytes: 1, sha256: sha256Hex("x") }],
    };
    await expectPermanentError(
      () => parseStorageManifest(Buffer.from(JSON.stringify(internalKey), "utf8")),
      "invalid_backup_artifact",
    );
    const entry = validManifest().objects[0]!;
    const duplicate = { ...validManifest(), objects: [entry, entry] };
    await expectPermanentError(
      () => parseStorageManifest(Buffer.from(JSON.stringify(duplicate), "utf8")),
      "invalid_backup_artifact",
    );
    const badDigest = {
      ...validManifest(),
      objects: [{ ...entry, sha256: "abc" }],
    };
    await expectPermanentError(
      () => parseStorageManifest(Buffer.from(JSON.stringify(badDigest), "utf8")),
      "invalid_backup_artifact",
    );
    const badSize = { ...validManifest(), objects: [{ ...entry, sizeBytes: 1.5 }] };
    await expectPermanentError(
      () => parseStorageManifest(Buffer.from(JSON.stringify(badSize), "utf8")),
      "invalid_backup_artifact",
    );
  });
});
