import { createHash } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { EXBO_ITEM_MAX_JSON_BYTES, parseExboItemFile, type ExboItemRecord } from "./exbo.ts";
import { parseExboItemIcon, type ExboItemIconRecord } from "./exbo-icon.ts";

export const EXBO_ARCHIVE_MAX_COMPRESSED_BYTES = 400 * 1024 * 1024;
export const EXBO_ARCHIVE_MAX_EXPANDED_BYTES = 1_200 * 1024 * 1024;
export const EXBO_ARCHIVE_MAX_ENTRIES = 40_000;
export const EXBO_ARCHIVE_MAX_ITEM_FILES = 6_000;
export const EXBO_ARCHIVE_MAX_ITEM_BYTES = 180 * 1024 * 1024;
export const EXBO_ARCHIVE_MAX_ICON_FILES = 6_000;
export const EXBO_ARCHIVE_MAX_ICON_BYTES = 2 * 1024 * 1024;
export const EXBO_ARCHIVE_MAX_ICON_TOTAL_BYTES = 80 * 1024 * 1024;
export const EXBO_ARCHIVE_MAX_SINGLE_ENTRY_READ_BYTES = EXBO_ARCHIVE_MAX_ICON_BYTES;
export const EXBO_ARCHIVE_MAX_PAX_BYTES = 1024 * 1024;
export const EXBO_ARCHIVE_DEFAULT_SAMPLE_LIMIT = 40;

export interface ExboItemArchiveIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ExboItemArchiveSample {
  readonly realm: ExboItemRecord["realm"];
  readonly id: string;
  readonly slug: string;
  readonly category: string;
  readonly itemType: ExboItemRecord["itemType"];
  readonly name: string;
  readonly sourcePath: string;
}

export interface ExboItemArchiveScanOptions {
  readonly sampleLimit?: number;
  /** Called once for each validated item. Awaiting it provides backpressure. */
  readonly onItem?: (item: ExboItemRecord) => void | Promise<void>;
  /** Called once for each validated PNG icon. Awaiting it provides backpressure. */
  readonly onIcon?: (icon: ExboItemIconRecord) => void | Promise<void>;
  readonly maxIconFiles?: number;
  readonly maxIconBytes?: number;
  readonly maxIconTotalBytes?: number;
  readonly maxExpandedBytes?: number;
  readonly maxEntries?: number;
  readonly maxItemFiles?: number;
  readonly maxItemBytes?: number;
}

export interface ExboItemArchiveScanResult {
  readonly archiveSha256: string;
  readonly compressedBytes: number;
  readonly expandedBytes: number;
  readonly entriesScanned: number;
  readonly itemFiles: number;
  readonly itemsParsed: number;
  readonly variantFilesSkipped: number;
  readonly invalidFiles: number;
  readonly itemBytes: number;
  readonly iconFiles: number;
  readonly iconsParsed: number;
  readonly invalidIcons: number;
  readonly iconBytes: number;
  readonly samples: readonly ExboItemArchiveSample[];
  readonly issues: readonly ExboItemArchiveIssue[];
}

function archiveError(code: string, message: string): Error {
  const error = new Error(message);
  error.name = "ExboItemArchiveError";
  Object.assign(error, { code });
  return error;
}

function readCString(buffer: Buffer): string {
  const nul = buffer.indexOf(0);
  return buffer.subarray(0, nul === -1 ? buffer.length : nul).toString("utf8");
}

function parseOctal(buffer: Buffer, field: string): number {
  if ((buffer[0] ?? 0) & 0x80) {
    throw archiveError("invalid_tar_number", `TAR ${field} uses an unsupported base-256 number.`);
  }
  const raw = readCString(buffer).trim();
  if (raw.length === 0) {
    return 0;
  }
  if (!/^[0-7]+$/.test(raw)) {
    throw archiveError("invalid_tar_number", `TAR ${field} is not a valid octal number.`);
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw archiveError("invalid_tar_number", `TAR ${field} is outside the safe integer range.`);
  }
  return value;
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseOctal(header.subarray(148, 156), "checksum");
  let actual = 0;
  for (let index = 0; index < header.length; index += 1) {
    actual += index >= 148 && index < 156 ? 32 : (header[index] ?? 0);
  }
  if (actual !== expected) {
    throw archiveError("invalid_tar_checksum", "A TAR header failed its checksum validation.");
  }
}

function parsePaxHeaders(buffer: Buffer): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space < 0) {
      throw archiveError("invalid_pax_header", "A PAX record is missing its length separator.");
    }
    const lengthText = buffer.subarray(offset, space).toString("ascii");
    if (!/^[1-9][0-9]*$/.test(lengthText)) {
      throw archiveError("invalid_pax_header", "A PAX record has an invalid byte length.");
    }
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end > buffer.length || end <= space + 2) {
      throw archiveError("invalid_pax_header", "A PAX record extends beyond its header payload.");
    }
    const record = buffer.subarray(space + 1, end - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals <= 0) {
      throw archiveError("invalid_pax_header", "A PAX record must contain a key and value.");
    }
    result[record.slice(0, equals)] = record.slice(equals + 1);
    offset = end;
  }
  return result;
}

function normalizeArchivePath(rawPath: string): string {
  let path = rawPath;
  while (path.startsWith("./")) {
    path = path.slice(2);
  }
  path = path.replace(/\/+$/, "");
  if (
    path.length === 0 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.length > 4_096
  ) {
    throw archiveError("unsafe_archive_path", "The archive contains an unsafe entry path.");
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw archiveError("unsafe_archive_path", "The archive contains an unsafe path segment.");
  }
  if (segments.length < 2) {
    return "";
  }
  // GitHub source archives have a single generated repository-root directory.
  // Ignore it; source paths are always relative to the repository root.
  return segments.slice(1).join("/");
}

class AsyncByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private readonly maxBytes: number;
  private readonly chunks: Buffer[] = [];
  private chunkOffset = 0;
  private available = 0;
  private ended = false;
  private receivedBytes = 0;

  constructor(source: AsyncIterable<Uint8Array>, maxBytes: number) {
    this.iterator = source[Symbol.asyncIterator]();
    this.maxBytes = maxBytes;
  }

  get bytesRead(): number {
    return this.receivedBytes;
  }

  private async fill(length: number): Promise<void> {
    while (this.available < length && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      this.receivedBytes += chunk.byteLength;
      if (this.receivedBytes > this.maxBytes) {
        throw archiveError(
          "archive_expanded_size_limit",
          "The expanded repository archive exceeds the configured size limit.",
        );
      }
      if (chunk.byteLength > 0) {
        this.chunks.push(chunk);
        this.available += chunk.byteLength;
      }
    }
  }

  async readExactly(length: number): Promise<Buffer | null> {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > EXBO_ARCHIVE_MAX_SINGLE_ENTRY_READ_BYTES
    ) {
      throw archiveError("invalid_tar_read", "A TAR field requested an invalid read length.");
    }
    if (length === 0) {
      return Buffer.alloc(0);
    }
    await this.fill(length);
    if (this.available === 0 && this.ended) {
      return null;
    }
    if (this.available < length) {
      throw archiveError("truncated_tar", "The repository archive ended inside a TAR entry.");
    }

    const output = Buffer.allocUnsafe(length);
    let outputOffset = 0;
    while (outputOffset < length) {
      const current = this.chunks[0];
      if (!current) {
        throw archiveError("truncated_tar", "The archive stream lost buffered bytes.");
      }
      const remaining = current.byteLength - this.chunkOffset;
      const take = Math.min(remaining, length - outputOffset);
      current.copy(output, outputOffset, this.chunkOffset, this.chunkOffset + take);
      outputOffset += take;
      this.chunkOffset += take;
      this.available -= take;
      if (this.chunkOffset === current.byteLength) {
        this.chunks.shift();
        this.chunkOffset = 0;
      }
    }
    return output;
  }

  async skip(length: number): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const take = Math.min(remaining, 64 * 1024);
      const chunk = await this.readExactly(take);
      if (!chunk) {
        throw archiveError("truncated_tar", "The repository archive ended inside a file body.");
      }
      remaining -= take;
    }
  }

  async drain(): Promise<void> {
    while (!this.ended || this.available > 0) {
      if (this.available > 0) {
        const take = Math.min(this.available, 64 * 1024);
        await this.readExactly(take);
      } else {
        await this.fill(1);
      }
    }
  }
}

function isItemJsonPath(path: string): boolean {
  return (
    (path.startsWith("global/items/") || path.startsWith("ru/items/")) && path.endsWith(".json")
  );
}

function isVariantItemJson(path: string): boolean {
  return isItemJsonPath(path) && path.split("/").includes("_variants");
}

function isIconPngPath(path: string): boolean {
  return (
    (path.startsWith("global/icons/") || path.startsWith("ru/icons/")) && path.endsWith(".png")
  );
}

function isRegularFile(typeFlag: string): boolean {
  return typeFlag === "\0" || typeFlag === "0" || typeFlag === "7";
}

/**
 * Scans a GitHub-generated TAR.GZ archive without buffering the expanded
 * repository. Only primary JSON item files in global/items and ru/items are
 * parsed; all other archive content is streamed past. No database or object
 * storage writes are performed by this module.
 */
export async function scanExboItemTarGz(
  input: Readable,
  options: ExboItemArchiveScanOptions = {},
): Promise<ExboItemArchiveScanResult> {
  const sampleLimit = options.sampleLimit ?? EXBO_ARCHIVE_DEFAULT_SAMPLE_LIMIT;
  const maxExpandedBytes = options.maxExpandedBytes ?? EXBO_ARCHIVE_MAX_EXPANDED_BYTES;
  const maxEntries = options.maxEntries ?? EXBO_ARCHIVE_MAX_ENTRIES;
  const maxItemFiles = options.maxItemFiles ?? EXBO_ARCHIVE_MAX_ITEM_FILES;
  const maxItemBytes = options.maxItemBytes ?? EXBO_ARCHIVE_MAX_ITEM_BYTES;
  const maxIconFiles = options.maxIconFiles ?? EXBO_ARCHIVE_MAX_ICON_FILES;
  const maxIconBytes = options.maxIconBytes ?? EXBO_ARCHIVE_MAX_ICON_BYTES;
  const maxIconTotalBytes = options.maxIconTotalBytes ?? EXBO_ARCHIVE_MAX_ICON_TOTAL_BYTES;

  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 500) {
    throw archiveError("invalid_scan_options", "sampleLimit must be an integer from 0 to 500.");
  }
  if (
    !Number.isSafeInteger(maxExpandedBytes) ||
    maxExpandedBytes < 512 ||
    maxExpandedBytes > EXBO_ARCHIVE_MAX_EXPANDED_BYTES
  ) {
    throw archiveError(
      "invalid_scan_options",
      "maxExpandedBytes must be between 512 bytes and the supported archive expansion limit.",
    );
  }
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > EXBO_ARCHIVE_MAX_ENTRIES
  ) {
    throw archiveError("invalid_scan_options", "maxEntries is outside its supported range.");
  }
  if (
    !Number.isSafeInteger(maxItemFiles) ||
    maxItemFiles < 1 ||
    maxItemFiles > EXBO_ARCHIVE_MAX_ITEM_FILES
  ) {
    throw archiveError("invalid_scan_options", "maxItemFiles is outside its supported range.");
  }
  if (
    !Number.isSafeInteger(maxItemBytes) ||
    maxItemBytes < 1 ||
    maxItemBytes > EXBO_ARCHIVE_MAX_ITEM_BYTES
  ) {
    throw archiveError("invalid_scan_options", "maxItemBytes is outside its supported range.");
  }

  if (
    !Number.isSafeInteger(maxIconFiles) ||
    maxIconFiles < 1 ||
    maxIconFiles > EXBO_ARCHIVE_MAX_ICON_FILES
  ) {
    throw archiveError("invalid_scan_options", "maxIconFiles is outside its supported range.");
  }
  if (
    !Number.isSafeInteger(maxIconBytes) ||
    maxIconBytes < 33 ||
    maxIconBytes > EXBO_ARCHIVE_MAX_ICON_BYTES
  ) {
    throw archiveError("invalid_scan_options", "maxIconBytes is outside its supported range.");
  }
  if (
    !Number.isSafeInteger(maxIconTotalBytes) ||
    maxIconTotalBytes < 1 ||
    maxIconTotalBytes > EXBO_ARCHIVE_MAX_ICON_TOTAL_BYTES
  ) {
    throw archiveError("invalid_scan_options", "maxIconTotalBytes is outside its supported range.");
  }

  const archiveHash = createHash("sha256");
  let compressedBytes = 0;
  const hashStream = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      compressedBytes += buffer.byteLength;
      if (compressedBytes > EXBO_ARCHIVE_MAX_COMPRESSED_BYTES) {
        callback(
          archiveError(
            "archive_compressed_size_limit",
            "The compressed repository archive exceeds the configured size limit.",
          ),
        );
        input.destroy();
        return;
      }
      archiveHash.update(buffer);
      callback(null, buffer);
    },
  });
  const gunzip = createGunzip();
  input.on("error", (error) => hashStream.destroy(error));
  hashStream.on("error", (error) => gunzip.destroy(error));
  input.pipe(hashStream).pipe(gunzip);

  const reader = new AsyncByteReader(gunzip, maxExpandedBytes);
  const samples: ExboItemArchiveSample[] = [];
  const issues: ExboItemArchiveIssue[] = [];
  const seenPaths = new Set<string>();
  const seenSlugs = new Set<string>();
  let entriesScanned = 0;
  let itemFiles = 0;
  let itemsParsed = 0;
  let variantFilesSkipped = 0;
  let invalidFiles = 0;
  let itemBytes = 0;
  let iconFiles = 0;
  let iconsParsed = 0;
  let invalidIcons = 0;
  let iconBytes = 0;
  let globalPax: Record<string, string> = {};
  let localPax: Record<string, string> = {};
  let longName: string | null = null;
  let foundEndMarker = false;

  try {
    for (;;) {
      const header = await reader.readExactly(512);
      if (!header) {
        break;
      }
      if (header.every((byte) => byte === 0)) {
        foundEndMarker = true;
        break;
      }
      verifyTarChecksum(header);
      entriesScanned += 1;
      if (entriesScanned > maxEntries) {
        throw archiveError("archive_entry_limit", "The archive contains too many TAR entries.");
      }

      const headerName = readCString(header.subarray(0, 100));
      const prefix = readCString(header.subarray(345, 500));
      const headerPath = prefix.length > 0 ? `${prefix}/${headerName}` : headerName;
      const typeFlag = String.fromCharCode(header[156] ?? 0);
      let entrySize = parseOctal(header.subarray(124, 136), "size");

      if (typeFlag === "x" || typeFlag === "g" || typeFlag === "L") {
        if (entrySize > EXBO_ARCHIVE_MAX_PAX_BYTES) {
          throw archiveError("archive_extension_limit", "A TAR extension header is too large.");
        }
        const payload = (await reader.readExactly(entrySize)) ?? Buffer.alloc(0);
        const padding = (512 - (entrySize % 512)) % 512;
        if (padding > 0) {
          await reader.skip(padding);
        }
        if (typeFlag === "L") {
          longName = readCString(payload);
        } else if (typeFlag === "g") {
          globalPax = { ...globalPax, ...parsePaxHeaders(payload) };
        } else {
          localPax = parsePaxHeaders(payload);
        }
        continue;
      }

      const pathValue = localPax.path ?? longName ?? globalPax.path ?? headerPath;
      if (localPax.size !== undefined) {
        const paxSize = Number(localPax.size);
        if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
          throw archiveError("invalid_tar_number", "A PAX size value is invalid.");
        }
        entrySize = paxSize;
      }
      localPax = {};
      longName = null;

      const normalizedPath = normalizeArchivePath(pathValue);
      if (normalizedPath.length === 0) {
        await reader.skip(entrySize);
      } else if (isVariantItemJson(normalizedPath)) {
        variantFilesSkipped += 1;
        await reader.skip(entrySize);
        const padding = (512 - (entrySize % 512)) % 512;
        if (padding > 0) {
          await reader.skip(padding);
        }
      } else if (isItemJsonPath(normalizedPath)) {
        itemFiles += 1;
        if (itemFiles > maxItemFiles) {
          throw archiveError(
            "archive_item_file_limit",
            "The archive contains too many item JSON files.",
          );
        }
        if (!isRegularFile(typeFlag)) {
          throw archiveError("invalid_item_file_type", "An item JSON path is not a regular file.");
        }
        if (seenPaths.has(normalizedPath)) {
          throw archiveError(
            "duplicate_item_path",
            "The archive contains duplicate item JSON paths.",
          );
        }
        seenPaths.add(normalizedPath);
        if (entrySize > EXBO_ITEM_MAX_JSON_BYTES) {
          invalidFiles += 1;
          if (issues.length < sampleLimit) {
            issues.push({
              path: normalizedPath,
              code: "file_too_large",
              message: "The item JSON file exceeds the configured per-file size limit.",
            });
          }
          await reader.skip(entrySize);
        } else {
          itemBytes += entrySize;
          if (itemBytes > maxItemBytes) {
            throw archiveError(
              "archive_item_bytes_limit",
              "The archive exceeds the selected item JSON byte limit.",
            );
          }
          const body = await reader.readExactly(entrySize);
          if (!body) {
            throw archiveError(
              "truncated_tar",
              "An item JSON file has an empty or truncated body.",
            );
          }
          const parsed = parseExboItemFile(normalizedPath, body.toString("utf8"));
          if (parsed.kind === "item") {
            if (seenSlugs.has(parsed.item.slug)) {
              invalidFiles += 1;
              if (issues.length < sampleLimit) {
                issues.push({
                  path: normalizedPath,
                  code: "duplicate_item_slug",
                  message:
                    "The archive contains multiple JSON files with the same realm and item ID.",
                });
              }
            } else {
              seenSlugs.add(parsed.item.slug);
              itemsParsed += 1;
              if (samples.length < sampleLimit) {
                samples.push({
                  realm: parsed.item.realm,
                  id: parsed.item.id,
                  slug: parsed.item.slug,
                  category: parsed.item.category,
                  itemType: parsed.item.itemType,
                  name: parsed.item.name,
                  sourcePath: parsed.item.sourcePath,
                });
              }
              await options.onItem?.(parsed.item);
            }
          } else if (parsed.kind === "skip") {
            variantFilesSkipped += 1;
          } else {
            invalidFiles += 1;
            if (issues.length < sampleLimit) {
              issues.push({
                path: normalizedPath,
                code: parsed.code,
                message: parsed.message,
              });
            }
          }
        }
        const padding = (512 - (entrySize % 512)) % 512;
        if (padding > 0) {
          await reader.skip(padding);
        }
      } else if (isIconPngPath(normalizedPath)) {
        iconFiles += 1;
        if (iconFiles > maxIconFiles) {
          throw archiveError(
            "archive_icon_file_limit",
            "The archive contains too many PNG icon files.",
          );
        }
        if (!isRegularFile(typeFlag)) {
          throw archiveError("invalid_icon_file_type", "An icon PNG path is not a regular file.");
        }
        if (seenPaths.has(normalizedPath)) {
          throw archiveError("duplicate_icon_path", "The archive contains duplicate icon paths.");
        }
        seenPaths.add(normalizedPath);
        if (entrySize > maxIconBytes) {
          invalidIcons += 1;
          if (issues.length < sampleLimit) {
            issues.push({
              path: normalizedPath,
              code: "icon_too_large",
              message: "The PNG icon exceeds the configured per-file size limit.",
            });
          }
          await reader.skip(entrySize);
        } else {
          iconBytes += entrySize;
          if (iconBytes > maxIconTotalBytes) {
            throw archiveError(
              "archive_icon_bytes_limit",
              "The archive exceeds the selected icon byte limit.",
            );
          }
          const body = await reader.readExactly(entrySize);
          if (!body) {
            throw archiveError("truncated_tar", "A PNG icon file has an empty or truncated body.");
          }
          const parsed = parseExboItemIcon(normalizedPath, body);
          if (parsed.kind === "icon") {
            iconsParsed += 1;
            await options.onIcon?.(parsed.icon);
          } else if (parsed.kind === "skip") {
            variantFilesSkipped += 1;
          } else {
            invalidIcons += 1;
            if (issues.length < sampleLimit) {
              issues.push({ path: normalizedPath, code: parsed.code, message: parsed.message });
            }
          }
        }
        const padding = (512 - (entrySize % 512)) % 512;
        if (padding > 0) {
          await reader.skip(padding);
        }
      } else {
        await reader.skip(entrySize);
      }
      if (
        !isItemJsonPath(normalizedPath) &&
        !isVariantItemJson(normalizedPath) &&
        !isIconPngPath(normalizedPath) &&
        entrySize > 0 &&
        normalizedPath.length > 0
      ) {
        const padding = (512 - (entrySize % 512)) % 512;
        if (padding > 0) {
          await reader.skip(padding);
        }
      }
    }

    if (!foundEndMarker) {
      throw archiveError("missing_tar_end_marker", "The TAR archive is missing its end marker.");
    }
    await reader.drain();
    return {
      archiveSha256: archiveHash.digest("hex"),
      compressedBytes,
      expandedBytes: reader.bytesRead,
      entriesScanned,
      itemFiles,
      itemsParsed,
      variantFilesSkipped,
      invalidFiles,
      itemBytes,
      iconFiles,
      iconsParsed,
      invalidIcons,
      iconBytes,
      samples,
      issues,
    };
  } catch (error) {
    input.destroy();
    hashStream.destroy();
    gunzip.destroy();
    throw error;
  }
}
