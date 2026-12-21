import type { ClaimImportFormat } from "@stalcraft/core";

/**
 * Client-side idempotency helpers for the owner imports UI (T-204).
 *
 * One Apply intent gets one random UUID idempotency key. The key is kept in
 * `sessionStorage` together with the format and a SHA-256 digest of the file
 * text, so a retry after a lost response or a page reload reuses the same key
 * and the server returns the stored report instead of importing again. Once
 * the final Apply report is received the pending operation is closed (removed)
 * and a new intentional Apply of the same file generates a new key.
 *
 * The digest mirrors the server formula: sha256(`${format}\n${content}`).
 */

export const IMPORT_PENDING_OPERATION_STORAGE_KEY = "stalcraft.imports.pendingApplyOperation.v1";

export interface PendingImportOperation {
  readonly idempotencyKey: string;
  readonly format: ClaimImportFormat;
  readonly contentDigest: string;
}

export type ImportOperationStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export function isImportIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function createImportIdempotencyKey(): string {
  return crypto.randomUUID();
}

export async function computeImportContentDigest(
  format: ClaimImportFormat,
  content: string,
): Promise<string> {
  const data = new TextEncoder().encode(`${format}\n${content}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isPendingImportOperation(value: unknown): value is PendingImportOperation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    isImportIdempotencyKey(candidate.idempotencyKey) &&
    (candidate.format === "json" || candidate.format === "yaml") &&
    typeof candidate.contentDigest === "string" &&
    DIGEST_PATTERN.test(candidate.contentDigest)
  );
}

/** Returns `window.sessionStorage` when available; never throws. */
export function getImportOperationStorage(): ImportOperationStorage | null {
  try {
    if (typeof window === "undefined") {
      return null;
    }
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function readPendingImportOperation(
  storage: ImportOperationStorage | null,
): PendingImportOperation | null {
  if (storage === null) {
    return null;
  }
  try {
    const raw = storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    if (raw === null) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return isPendingImportOperation(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writePendingImportOperation(
  storage: ImportOperationStorage | null,
  pending: PendingImportOperation,
): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(IMPORT_PENDING_OPERATION_STORAGE_KEY, JSON.stringify(pending));
  } catch {
    // Storage may be unavailable (private mode, quota); the in-flight request
    // still carries the key, only cross-reload persistence is lost.
  }
}

export function clearPendingImportOperation(storage: ImportOperationStorage | null): void {
  if (storage === null) {
    return;
  }
  try {
    storage.removeItem(IMPORT_PENDING_OPERATION_STORAGE_KEY);
  } catch {
    // Nothing to clean up when storage is unavailable.
  }
}

/**
 * Returns the idempotency key of the pending operation for this exact
 * format + file content, or creates and persists a new one. A different file
 * (different digest) or a different format starts a new operation with a new
 * key; the previous pending operation is replaced.
 */
export function resolveImportIdempotencyKey(
  storage: ImportOperationStorage | null,
  format: ClaimImportFormat,
  contentDigest: string,
): string {
  const pending = readPendingImportOperation(storage);
  if (pending !== null && pending.format === format && pending.contentDigest === contentDigest) {
    return pending.idempotencyKey;
  }
  const idempotencyKey = createImportIdempotencyKey();
  writePendingImportOperation(storage, { idempotencyKey, format, contentDigest });
  return idempotencyKey;
}
