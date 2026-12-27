import { createHash } from "node:crypto";

export type GuideJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly GuideJsonValue[]
  | { readonly [key: string]: GuideJsonValue };

export type GuideJsonObject = { readonly [key: string]: GuideJsonValue };

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

function normalizeJson(value: unknown, seen: Set<object>): GuideJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Snapshot numbers must be finite.");
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("Snapshot cannot contain circular references.");
    seen.add(value);
    const ownKeys = Reflect.ownKeys(value);
    for (const key of ownKeys) {
      if (key === "length") continue;
      if (
        typeof key === "symbol" ||
        !/^(0|[1-9]\\d*)$/.test(key) ||
        Number(key) >= value.length
      ) {
        throw new TypeError("Snapshot arrays cannot contain symbol or custom properties.");
      }
    }
    const normalized: GuideJsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw new TypeError("Snapshot arrays cannot contain sparse entries.");
      }
      normalized.push(normalizeJson(value[index], seen));
    }
    seen.delete(value);
    return normalized;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const prototype = Object.getPrototypeOf(record) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Snapshot values must be plain JSON objects.");
    }
    if (seen.has(record)) throw new TypeError("Snapshot cannot contain circular references.");
    if (Object.getOwnPropertySymbols(record).length > 0) {
      throw new TypeError("Snapshot objects cannot contain symbol keys.");
    }
    const enumerableKeys = Object.keys(record);
    if (Object.getOwnPropertyNames(record).length !== enumerableKeys.length) {
      throw new TypeError("Snapshot objects cannot contain non-enumerable properties.");
    }
    seen.add(record);
    const normalized: Record<string, GuideJsonValue> = Object.create(null) as Record<
      string,
      GuideJsonValue
    >;
    for (const key of enumerableKeys.sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (!descriptor || !("value" in descriptor)) {
        throw new TypeError("Snapshot objects cannot contain accessor properties.");
      }
      if (descriptor.value === undefined) {
        throw new TypeError("Snapshot cannot contain undefined values.");
      }
      normalized[key] = normalizeJson(descriptor.value, seen);
    }
    seen.delete(record);
    return normalized;
  }
  throw new TypeError("Snapshot must contain JSON-compatible values only.");
}

/**
 * Produces a deterministic object-key order before serialization. Arrays retain
 * their order because guide item order is meaningful and part of the snapshot.
 */
export function canonicalizeGuideSnapshot(value: unknown): GuideJsonObject {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError("A guide content snapshot must be a plain JSON object.");
  }
  const normalized = normalizeJson(value, new Set());
  if (normalized === null || Array.isArray(normalized) || typeof normalized !== "object") {
    throw new TypeError("A guide content snapshot must be a JSON object.");
  }
  return normalized as unknown as GuideJsonObject;
}

export function serializeGuideSnapshot(value: unknown): string {
  const serialized = JSON.stringify(canonicalizeGuideSnapshot(value));
  if (Buffer.byteLength(serialized, "utf8") > MAX_SNAPSHOT_BYTES) {
    throw new RangeError("Guide content snapshot exceeds the 2 MiB limit.");
  }
  return serialized;
}

export function hashGuideContentSnapshot(value: unknown): string {
  return createHash("sha256").update(serializeGuideSnapshot(value), "utf8").digest("hex");
}
