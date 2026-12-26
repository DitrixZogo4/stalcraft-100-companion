import type { ClaimImportFormat } from "@stalcraft/core";

/**
 * Client-side idempotency helpers for the owner imports UI (T-204).
 *
 * The UI has at most one active (unresolved) Apply operation. It gets one
 * random UUID idempotency key, kept in `sessionStorage` together with the
 * format and a SHA-256 digest of the file text, so a retry after a lost
 * response or a page reload reuses the same key and the server returns the
 * stored report instead of importing again.
 *
 * The pending operation is never deleted, overwritten or replaced before a
 * terminal result is received: a final Apply report or a confirmed 409
 * `idempotency_conflict`. Network errors, 5xx responses (including 503
 * `operation_pending`), Reset, reload, another file or another format are not
 * proof that the server operation did not run. A stored value that is damaged
 * or cannot be read is not deleted automatically either: the UI blocks Apply
 * instead of guessing the server state.
 *
 * Persistence is fail-closed: resolving a key only succeeds after the pending
 * operation was written to `sessionStorage` and read back successfully. When
 * storage is unavailable or throws, no key is handed out and the UI must not
 * send an Apply request (it could not be retried safely without duplicates).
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

/** Result of inspecting the stored pending operation of this browser tab. */
export type PendingImportOperationState =
  | { readonly kind: "none" }
  | { readonly kind: "pending"; readonly pending: PendingImportOperation }
  | { readonly kind: "corrupted" }
  | { readonly kind: "unavailable" };

export interface ResolveImportIdempotencyKeyOptions {
  /**
   * Pending operation kept in memory by the current tab (for example in React
   * state). Used so a retry after a network error always reuses the same key
   * and so a known pending operation can be restored when storage was evicted.
   * It never overrides a damaged stored record and never replaces durable
   * storage: the candidate is still persisted and verified by reading it back
   * before use.
   */
  readonly inMemoryPending?: PendingImportOperation | null;
  /**
   * Creates a new key after a terminal result (final report or confirmed
   * 409) whose storage cleanup could not be verified. Only valid for an
   * operation already known to be terminal; it replaces the stale stored
   * value with a new pending operation.
   */
  readonly forceNew?: boolean;
}

export type ImportIdempotencyError =
  "storage_unavailable" | "pending_operation_conflict" | "pending_operation_corrupted";

export type ImportIdempotencyResolution =
  | {
      readonly ok: true;
      readonly idempotencyKey: string;
      readonly pending: PendingImportOperation;
    }
  | { readonly ok: false; readonly error: ImportIdempotencyError };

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
  // Strict structure: exactly the three fields of the pending operation. Any
  // extra field is treated as a damaged record (fail-closed, never guessed).
  const keys = Object.keys(candidate);
  if (
    keys.length !== 3 ||
    !keys.includes("idempotencyKey") ||
    !keys.includes("format") ||
    !keys.includes("contentDigest")
  ) {
    return false;
  }
  return (
    isImportIdempotencyKey(candidate.idempotencyKey) &&
    (candidate.format === "json" || candidate.format === "yaml") &&
    typeof candidate.contentDigest === "string" &&
    DIGEST_PATTERN.test(candidate.contentDigest)
  );
}

function parsePendingImportOperation(raw: string | null): PendingImportOperation | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPendingImportOperation(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readRawPending(
  storage: ImportOperationStorage,
): { readonly ok: true; readonly raw: string | null } | { readonly ok: false } {
  try {
    return { ok: true, raw: storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY) };
  } catch {
    return { ok: false };
  }
}

function persistPending(storage: ImportOperationStorage, pending: PendingImportOperation): boolean {
  const serialized = JSON.stringify(pending);
  try {
    storage.setItem(IMPORT_PENDING_OPERATION_STORAGE_KEY, serialized);
    // Verify that the write really took effect: a silent no-op or a storage
    // that drops the value is treated as unavailable (fail-closed).
    return storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY) === serialized;
  } catch {
    return false;
  }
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

/**
 * Classifies a raw stored value. `null` (no key) is `none`; any present value
 * that is not a valid pending operation is `corrupted` and must be kept as-is.
 */
export function classifyPendingImportOperationRaw(raw: string | null): PendingImportOperationState {
  if (raw === null) {
    return { kind: "none" };
  }
  const pending = parsePendingImportOperation(raw);
  return pending === null ? { kind: "corrupted" } : { kind: "pending", pending };
}

/**
 * Inspects the stored pending operation. A stored value that exists but cannot
 * be parsed/validated is reported as `corrupted` (never silently discarded);
 * an absent value is `none`; a storage read failure or missing storage is
 * `unavailable`.
 */
export function inspectPendingImportOperation(
  storage: ImportOperationStorage | null,
): PendingImportOperationState {
  if (storage === null) {
    return { kind: "unavailable" };
  }
  const raw = readRawPending(storage);
  if (!raw.ok) {
    return { kind: "unavailable" };
  }
  return classifyPendingImportOperationRaw(raw.raw);
}

/** Returns the valid pending operation, or `null` when absent/damaged/unreadable. */
export function readPendingImportOperation(
  storage: ImportOperationStorage | null,
): PendingImportOperation | null {
  const state = inspectPendingImportOperation(storage);
  return state.kind === "pending" ? state.pending : null;
}

/**
 * Persists the pending operation. Returns `true` only when `setItem` did not
 * throw and the value was read back identically; `false` means the operation
 * must not be considered saved.
 */
export function writePendingImportOperation(
  storage: ImportOperationStorage | null,
  pending: PendingImportOperation,
): boolean {
  if (storage === null) {
    return false;
  }
  return persistPending(storage, pending);
}

/**
 * Removes the pending operation. Returns `true` only when the storage confirms
 * the key is gone; `false` means cleanup could not be verified. Must only be
 * called for a terminal result (final report or confirmed 409).
 */
export function clearPendingImportOperation(storage: ImportOperationStorage | null): boolean {
  if (storage === null) {
    return false;
  }
  try {
    storage.removeItem(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    return storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY) === null;
  } catch {
    return false;
  }
}

function matchesIntent(
  pending: PendingImportOperation | null,
  format: ClaimImportFormat,
  contentDigest: string,
): pending is PendingImportOperation {
  return pending !== null && pending.format === format && pending.contentDigest === contentDigest;
}

function isSamePendingOperation(
  left: PendingImportOperation,
  right: PendingImportOperation,
): boolean {
  return (
    left.idempotencyKey === right.idempotencyKey &&
    left.format === right.format &&
    left.contentDigest === right.contentDigest
  );
}

function createPending(format: ClaimImportFormat, contentDigest: string): PendingImportOperation {
  return {
    idempotencyKey: createImportIdempotencyKey(),
    format,
    contentDigest,
  };
}

/**
 * Returns the idempotency key of the single active pending operation.
 *
 * - The same format + file digest (from `inMemoryPending` or storage) reuses
 *   the stored UUID.
 * - A different file or format while a pending operation exists returns
 *   `{ ok: false, error: "pending_operation_conflict" }` and never writes:
 *   the stored UUID and digest stay untouched and no new UUID is generated.
 * - A damaged stored value returns `{ ok: false, error: "pending_operation_corrupted" }`
 *   and is left in place, even when the tab still knows a pending operation in
 *   memory: a damaged record may belong to an operation already executed.
 * - A new UUID is generated only when no pending operation exists (or after a
 *   terminal result set `forceNew` when its cleanup could not be verified).
 *
 * Fail-closed: when storage is missing, `getItem`/`setItem` throws, or the
 * write cannot be verified by reading it back, the function returns
 * `{ ok: false, error: "storage_unavailable" }` and never hands out a key that
 * could silently start a new operation on retry.
 */
export function resolveImportIdempotencyKey(
  storage: ImportOperationStorage | null,
  format: ClaimImportFormat,
  contentDigest: string,
  options: ResolveImportIdempotencyKeyOptions = {},
): ImportIdempotencyResolution {
  if (storage === null) {
    return { ok: false, error: "storage_unavailable" };
  }

  if (options.forceNew === true) {
    const fresh = createPending(format, contentDigest);
    if (!persistPending(storage, fresh)) {
      return { ok: false, error: "storage_unavailable" };
    }
    return { ok: true, idempotencyKey: fresh.idempotencyKey, pending: fresh };
  }

  const raw = readRawPending(storage);
  if (!raw.ok) {
    return { ok: false, error: "storage_unavailable" };
  }
  const stored = parsePendingImportOperation(raw.raw);
  if (raw.raw !== null && stored === null) {
    // A value exists in storage but is not a valid pending operation. It could
    // still belong to an operation the server has executed: block instead of
    // replacing or deleting it automatically.
    return { ok: false, error: "pending_operation_corrupted" };
  }
  const inMemory = options.inMemoryPending ?? null;

  if (raw.raw === null) {
    if (inMemory === null) {
      const fresh = createPending(format, contentDigest);
      if (!persistPending(storage, fresh)) {
        return { ok: false, error: "storage_unavailable" };
      }
      return { ok: true, idempotencyKey: fresh.idempotencyKey, pending: fresh };
    }
    if (!matchesIntent(inMemory, format, contentDigest)) {
      return { ok: false, error: "pending_operation_conflict" };
    }
    // Stored value is absent: restore the pending operation this tab still
    // knows and verify it by reading it back.
    if (!persistPending(storage, inMemory)) {
      return { ok: false, error: "storage_unavailable" };
    }
    return { ok: true, idempotencyKey: inMemory.idempotencyKey, pending: inMemory };
  }

  if (stored === null) {
    return { ok: false, error: "pending_operation_corrupted" };
  }
  if (inMemory !== null) {
    if (!matchesIntent(inMemory, format, contentDigest)) {
      return { ok: false, error: "pending_operation_conflict" };
    }
    if (!isSamePendingOperation(stored, inMemory)) {
      return { ok: false, error: "pending_operation_conflict" };
    }
    return { ok: true, idempotencyKey: inMemory.idempotencyKey, pending: inMemory };
  }
  if (!matchesIntent(stored, format, contentDigest)) {
    // One active operation only: another file/format must not replace the
    // pending UUID or its digest while the previous result is unconfirmed.
    return { ok: false, error: "pending_operation_conflict" };
  }
  return { ok: true, idempotencyKey: stored.idempotencyKey, pending: stored };
}
