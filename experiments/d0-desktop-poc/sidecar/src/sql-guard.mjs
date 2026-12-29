import { AppError } from "./errors.mjs";

/**
 * Tokenizer + guard for service-mode SQL.
 *
 * Service mode only accepts single statements starting with SELECT, VALUES,
 * INSERT, UPDATE or DELETE (or WITH ...). Everything that can mutate schema,
 * pragmas, connections, files or transactions is rejected before the statement
 * reaches node:sqlite. The DB actor applies the same guard again and uses the
 * SQLite authorizer as a third, engine-level layer.
 */

/** @typedef {{ type: "word" | "string" | "quoted" | "number" | "param" | "punct", value: string }} Token */

const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const DIGIT = /[0-9]/;

/**
 * @param {string} sql
 * @returns {Token[]}
 */
export function tokenizeSql(sql) {
  if (typeof sql !== "string") throw new AppError("INVALID_INPUT", "sql must be a string");
  /** @type {Token[]} */
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    // whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // -- line comment
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      continue;
    }
    // /* block comment */
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1)
        throw new AppError("SQL_GUARD_DENIED", "unterminated block comment", {
          reason: "unterminated_comment",
        });
      i = end + 2;
      continue;
    }
    // string literal '...'
    if (ch === "'") {
      let j = i + 1;
      let value = "";
      for (;;) {
        if (j >= sql.length)
          throw new AppError("SQL_GUARD_DENIED", "unterminated string literal", {
            reason: "unterminated_string",
          });
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            value += "'";
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        value += sql[j];
        j += 1;
      }
      tokens.push({ type: "string", value });
      i = j;
      continue;
    }
    // quoted identifier "..." or `...`
    if (ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      let value = "";
      for (;;) {
        if (j >= sql.length)
          throw new AppError("SQL_GUARD_DENIED", "unterminated quoted identifier", {
            reason: "unterminated_identifier",
          });
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) {
            value += quote;
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        value += sql[j];
        j += 1;
      }
      tokens.push({ type: "quoted", value });
      i = j;
      continue;
    }
    // [bracketed] identifier
    if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      if (end === -1)
        throw new AppError("SQL_GUARD_DENIED", "unterminated bracketed identifier", {
          reason: "unterminated_identifier",
        });
      tokens.push({ type: "quoted", value: sql.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    // bind parameters: ?NNN, :name, @name, $name
    if (ch === "?" || ch === ":" || ch === "@" || ch === "$") {
      let j = i + 1;
      if (ch === "?") {
        while (j < sql.length && DIGIT.test(sql[j])) j += 1;
      } else {
        while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j += 1;
      }
      tokens.push({ type: "param", value: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (WORD_START.test(ch)) {
      let j = i + 1;
      while (j < sql.length && WORD_PART.test(sql[j])) j += 1;
      tokens.push({ type: "word", value: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (DIGIT.test(ch) || (ch === "." && i + 1 < sql.length && DIGIT.test(sql[i + 1]))) {
      let j = i + 1;
      while (j < sql.length && /[0-9A-Fa-fxX._]/.test(sql[j])) j += 1;
      tokens.push({ type: "number", value: sql.slice(i, j) });
      i = j;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (["||", "<=", ">=", "<>", "!=", "==", "<<", ">>"].includes(two)) {
      tokens.push({ type: "punct", value: two });
      i += 2;
      continue;
    }
    tokens.push({ type: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

const FIRST_KEYWORD_KINDS = new Map([
  ["SELECT", "read"],
  ["VALUES", "read"],
  ["WITH", "read"],
  ["INSERT", "write"],
  ["UPDATE", "write"],
  ["DELETE", "write"],
]);

/** Keywords that are never allowed in service mode, regardless of position. */
const FORBIDDEN_KEYWORDS = new Set([
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "PRAGMA",
  "ATTACH",
  "DETACH",
  "VACUUM",
  "REINDEX",
  "ANALYZE",
  "CREATE",
  "DROP",
  "ALTER",
]);

/** Keywords that are only meaningful for DDL / connection control at statement start. */
const FORBIDDEN_FIRST_KEYWORDS = new Set([
  "REPLACE",
  "END",
  "EXPLAIN",
  "TRIGGER",
  "INDEX",
  "VIEW",
  "TABLE",
  "TEMP",
  "TEMPORARY",
]);

/**
 * @param {Token[]} tokens
 * @returns {string} uppercase value for word tokens, "" otherwise
 */
function wordUpper(token) {
  return token.type === "word" ? token.value.toUpperCase() : "";
}

/**
 * Validates and classifies a service-mode SQL statement.
 * Throws AppError(SQL_GUARD_DENIED) when the statement is not acceptable.
 *
 * @param {string} sql
 * @returns {{ kind: "read" | "write", keyword: string, tokens: Token[] }}
 */
export function analyzeServiceSql(sql) {
  const all = tokenizeSql(sql);
  // Trim trailing semicolons; anything left that contains ";" is multi-statement.
  let end = all.length;
  while (end > 0 && all[end - 1].type === "punct" && all[end - 1].value === ";") end -= 1;
  const tokens = all.slice(0, end);
  if (tokens.length === 0) {
    throw new AppError("SQL_GUARD_DENIED", "empty SQL statement", { reason: "empty_sql" });
  }
  if (tokens.some((t) => t.type === "punct" && t.value === ";")) {
    throw new AppError("SQL_GUARD_DENIED", "multiple SQL statements are not allowed", {
      reason: "multi_statement",
    });
  }
  const first = tokens[0];
  if (first.type !== "word" && first.type !== "quoted") {
    throw new AppError("SQL_GUARD_DENIED", "SQL statement must start with a keyword", {
      reason: "unexpected_start",
    });
  }
  const firstUpper = first.value.toUpperCase();
  if (FORBIDDEN_FIRST_KEYWORDS.has(firstUpper)) {
    throw new AppError("SQL_GUARD_DENIED", `forbidden statement keyword: ${firstUpper}`, {
      reason: "forbidden_keyword",
      keyword: firstUpper,
    });
  }
  const kind = FIRST_KEYWORD_KINDS.get(firstUpper);
  if (!kind) {
    throw new AppError(
      "SQL_GUARD_DENIED",
      `statement keyword not allowed in service mode: ${firstUpper}`,
      { reason: "forbidden_keyword", keyword: firstUpper },
    );
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const upper = wordUpper(token);
    if (!upper) continue;
    if (FORBIDDEN_KEYWORDS.has(upper)) {
      throw new AppError("SQL_GUARD_DENIED", `forbidden keyword in service SQL: ${upper}`, {
        reason: "forbidden_keyword",
        keyword: upper,
      });
    }
    if (upper === "OR" && i + 1 < tokens.length && wordUpper(tokens[i + 1]) === "REPLACE") {
      throw new AppError("SQL_GUARD_DENIED", "INSERT/UPDATE OR REPLACE is forbidden", {
        reason: "or_replace_forbidden",
      });
    }
    if (upper === "REPLACE" && i === 0) {
      throw new AppError("SQL_GUARD_DENIED", "REPLACE statement is forbidden", {
        reason: "replace_forbidden",
      });
    }
  }
  // WITH ... INSERT/UPDATE/DELETE is conservatively treated as a write.
  let effectiveKind = kind;
  if (firstUpper === "WITH") {
    const hasWrite = tokens.some((t) => ["INSERT", "UPDATE", "DELETE"].includes(wordUpper(t)));
    effectiveKind = hasWrite ? "write" : "read";
  }
  return { kind: effectiveKind, keyword: firstUpper, tokens };
}

/**
 * @param {string} sql
 * @returns {{ kind: "read" | "write", keyword: string }}
 */
export function assertServiceSql(sql) {
  const analysis = analyzeServiceSql(sql);
  return { kind: analysis.kind, keyword: analysis.keyword };
}
