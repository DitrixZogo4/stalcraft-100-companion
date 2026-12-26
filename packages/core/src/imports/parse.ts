/**
 * T-204: strict JSON / safe YAML parsing stage of the claims importer.
 *
 * This module only turns the uploaded file text into a plain JavaScript value
 * (or a file-level parse error). Schema validation lives in `validation.ts`
 * and database work in `service.ts`.
 *
 * JSON is parsed with `JSON.parse` (strict JSON: no comments, no trailing
 * commas, no NaN/Infinity). YAML is parsed with the `yaml` v2 library using
 * the YAML 1.2 core schema, with custom tags disabled, duplicate keys
 * rejected, exactly one document allowed and a hard alias-expansion limit.
 */
import {
  parseAllDocuments,
  type DocumentOptions,
  type ParseOptions,
  type SchemaOptions,
} from "yaml";
import {
  CLAIM_IMPORT_MAX_FILE_BYTES,
  CLAIM_IMPORT_MAX_FILE_ISSUES,
  CLAIM_IMPORT_MAX_YAML_ALIASES,
  type ClaimImportFormat,
  type ClaimImportIssue,
  type ClaimImportParseResult,
} from "./types.ts";

/**
 * Strict YAML 1.2 parsing options:
 *   - `core` schema only, custom/1.1 tags disabled (`resolveKnownTags: false`);
 *   - duplicate mapping keys are errors (`uniqueKeys: true`);
 *   - non-string/complex keys are errors (`stringKeys: true`);
 *   - YAML 1.2 core schema keeps timestamps as strings.
 */
const YAML_PARSE_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions = {
  schema: "core",
  version: "1.2",
  customTags: [],
  resolveKnownTags: false,
  uniqueKeys: true,
  stringKeys: true,
  strict: true,
  prettyErrors: true,
};

const TEXT_ENCODER = new TextEncoder();

function parseFailure(
  error: "invalid_file" | "file_too_large",
  code: string,
  message: string,
): ClaimImportParseResult {
  return { ok: false, error, issues: [{ path: "", code, message }] };
}

function errorPositionSuffix(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return "";
  }
  const linePos = (error as { linePos?: unknown }).linePos;
  if (!Array.isArray(linePos)) {
    return "";
  }
  const first = linePos[0] as { line?: unknown; col?: unknown } | undefined;
  if (
    !first ||
    typeof first.line !== "number" ||
    typeof first.col !== "number" ||
    !Number.isFinite(first.line) ||
    !Number.isFinite(first.col)
  ) {
    return "";
  }
  return ` (line ${Math.trunc(first.line)}, column ${Math.trunc(first.col)})`;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function parseJsonSource(content: string): ClaimImportParseResult {
  try {
    return { ok: true, value: JSON.parse(content) as unknown };
  } catch {
    // Never echo the parser message: it may contain a snippet of the file.
    return parseFailure("invalid_file", "invalid_file", "The file is not valid JSON.");
  }
}

function parseYamlSource(content: string): ClaimImportParseResult {
  let docs: ReturnType<typeof parseAllDocuments>;
  try {
    docs = parseAllDocuments(content, YAML_PARSE_OPTIONS);
  } catch {
    return parseFailure("invalid_file", "invalid_file", "The file is not valid YAML.");
  }
  if (docs.length === 0) {
    return parseFailure("invalid_file", "empty_file", "The import file is empty.");
  }
  if (docs.length > 1) {
    return parseFailure(
      "invalid_file",
      "multiple_documents",
      "The YAML file must contain exactly one document.",
    );
  }
  const doc = docs[0];
  if (!doc) {
    return parseFailure("invalid_file", "empty_file", "The import file is empty.");
  }
  if (doc.contents === null) {
    return parseFailure("invalid_file", "empty_file", "The import file is empty.");
  }

  const issues: ClaimImportIssue[] = [];
  const seen = new Set<string>();
  const pushIssue = (code: string, message: string): void => {
    const key = `${code}|${message}`;
    if (seen.has(key) || issues.length >= CLAIM_IMPORT_MAX_FILE_ISSUES) {
      return;
    }
    seen.add(key);
    issues.push({ path: "", code, message });
  };

  for (const error of doc.errors) {
    const code = errorCodeOf(error);
    if (code === "DUPLICATE_KEY") {
      pushIssue(
        "duplicate_key",
        "YAML mapping keys must be unique; duplicate keys are not allowed.",
      );
    } else if (code === "RESOURCE_EXHAUSTION") {
      pushIssue(
        "file_too_complex",
        "The YAML document is too complex (excessive nesting or alias expansion).",
      );
    } else {
      pushIssue("invalid_file", `The file is not valid YAML${errorPositionSuffix(error)}.`);
    }
  }

  // Unknown or custom YAML tags surface as warnings; import files must not use
  // any tags outside the YAML 1.2 core schema.
  for (const warning of doc.warnings) {
    if (errorCodeOf(warning) === "TAG_RESOLVE_FAILED") {
      pushIssue("unsupported_yaml_tag", "YAML tags are not allowed in import files.");
    }
  }

  if (issues.length > 0) {
    return { ok: false, error: "invalid_file", issues };
  }

  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: CLAIM_IMPORT_MAX_YAML_ALIASES });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/excessive alias count/i.test(message) || error instanceof RangeError) {
      return parseFailure(
        "invalid_file",
        "file_too_complex",
        "The YAML document is too complex (excessive nesting or alias expansion).",
      );
    }
    return parseFailure("invalid_file", "invalid_file", "The file is not valid YAML.");
  }
  return { ok: true, value };
}

/**
 * Parses import file text into a plain value. Enforces the file-size limit,
 * rejects empty files and returns stable file-level errors (`invalid_file`,
 * `file_too_large`) without leaking file content in messages.
 */
export function parseClaimImportSource(
  content: string,
  format: ClaimImportFormat,
): ClaimImportParseResult {
  if (typeof content !== "string") {
    return parseFailure("invalid_file", "invalid_file", "The import file content must be text.");
  }
  if (TEXT_ENCODER.encode(content).length > CLAIM_IMPORT_MAX_FILE_BYTES) {
    return parseFailure(
      "file_too_large",
      "file_too_large",
      `The import file must not exceed ${CLAIM_IMPORT_MAX_FILE_BYTES} bytes (256 KiB).`,
    );
  }
  if (content.trim().length === 0) {
    return parseFailure("invalid_file", "empty_file", "The import file is empty.");
  }
  return format === "json" ? parseJsonSource(content) : parseYamlSource(content);
}
