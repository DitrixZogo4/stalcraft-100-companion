import { describe, expect, it } from "vitest";
import type { ClaimImportReport } from "@stalcraft/core";
import {
  IMPORT_FORMAT_LABELS,
  IMPORT_FORMAT_OPTIONS,
  IMPORT_ROW_STATUS_LABELS,
  IMPORT_ROW_STATUS_TONES,
  describeImportError,
  describeImportIssue,
  describeImportRowStatus,
  detectImportFormatFromFileName,
  formatImportFileSize,
  formatImportIssueLine,
  formatImportTotals,
} from "../../lib/imports/format.ts";

function sampleReport(): ClaimImportReport {
  return {
    mode: "apply",
    total: 3,
    succeeded: 1,
    failed: 1,
    notProcessed: 1,
    aborted: false,
    rows: [
      {
        rowNumber: 1,
        claimKey: "fixture.import.row",
        status: "success",
        claimId: "0199f0a0-0000-7000-8000-000000009001",
        issues: [],
      },
      {
        rowNumber: 2,
        claimKey: "fixture.import.bad",
        status: "failed",
        claimId: null,
        issues: [{ path: "evidence[0].sourceId", code: "source_not_found", message: "raw" }],
      },
      { rowNumber: 3, claimKey: null, status: "not_processed", claimId: null, issues: [] },
    ],
  };
}

describe("imports format helpers (unit)", () => {
  it("detects the import format from a file name extension", () => {
    expect(detectImportFormatFromFileName("claims.json")).toBe("json");
    expect(detectImportFormatFromFileName("CLAIMS.JSON")).toBe("json");
    expect(detectImportFormatFromFileName("claims.yaml")).toBe("yaml");
    expect(detectImportFormatFromFileName("claims.yml")).toBe("yaml");
    expect(detectImportFormatFromFileName(" claims.YML ")).toBe("yaml");
    expect(detectImportFormatFromFileName("claims.txt")).toBeNull();
    expect(detectImportFormatFromFileName("claims")).toBeNull();
    expect(detectImportFormatFromFileName("")).toBeNull();
  });

  it("formats file sizes in binary units", () => {
    expect(formatImportFileSize(0)).toBe("0 Б");
    expect(formatImportFileSize(512)).toBe("512 Б");
    expect(formatImportFileSize(1024)).toBe("1,0 КиБ");
    expect(formatImportFileSize(256 * 1024)).toBe("256,0 КиБ");
    expect(formatImportFileSize(1024 * 1024)).toBe("1,00 МиБ");
    expect(formatImportFileSize(-5)).toBe("0 Б");
    expect(formatImportFileSize(Number.NaN)).toBe("0 Б");
  });

  it("exposes stable labels and badge tones", () => {
    expect(IMPORT_FORMAT_OPTIONS).toEqual(["json", "yaml"]);
    expect(IMPORT_FORMAT_LABELS).toEqual({ json: "JSON", yaml: "YAML" });
    expect(IMPORT_ROW_STATUS_LABELS).toEqual({
      success: "Успешно",
      failed: "Ошибка",
      not_processed: "Не обработано",
    });
    expect(IMPORT_ROW_STATUS_TONES).toEqual({
      success: "badge-ok",
      failed: "badge-error",
      not_processed: "badge-muted",
    });
  });

  it("describes known issue codes and falls back to the safe server message", () => {
    expect(
      describeImportIssue({
        code: "confidence_review_required",
        message: "server fallback",
      }),
    ).toBe('Новые утверждения можно импортировать только со статусом "unconfirmed".');
    expect(
      describeImportIssue({ code: "source_not_found", message: "Source does not exist." }),
    ).toBe("Источник (sourceId) не существует.");
    expect(
      describeImportIssue({ code: "some_unknown_code", message: "Safe server message." }),
    ).toBe("Safe server message.");
    expect(
      describeImportIssue({ code: "invalid_idempotency_key", message: "server fallback" }),
    ).toContain("ключ идемпотентности");
    expect(
      describeImportIssue({ code: "idempotency_conflict", message: "server fallback" }),
    ).toContain("уже использован для другого файла");
    expect(
      describeImportIssue({ code: "operation_pending", message: "server fallback" }),
    ).toContain("тот же ключ идемпотентности");
  });

  it("formats issue lines with and without a field path", () => {
    expect(
      formatImportIssueLine({
        path: "evidence[0].sourceId",
        code: "source_not_found",
        message: "Source does not exist.",
      }),
    ).toBe("evidence[0].sourceId: Источник (sourceId) не существует.");
    expect(
      formatImportIssueLine({
        path: "",
        code: "internal",
        message: "Internal message.",
      }),
    ).toBe("Внутренняя ошибка обработки записи. Обработка остановлена.");
  });

  it("describes file-level and HTTP error codes safely", () => {
    expect(describeImportError("unauthorized")).toContain("Сессия владельца истекла");
    expect(describeImportError("csrf")).toContain("CSRF");
    expect(describeImportError("payload_too_large")).toContain("слишком большой");
    expect(describeImportError("file_too_large")).toContain("256 КиБ");
    expect(describeImportError("invalid_file")).toContain("не прошёл проверку");
    expect(describeImportError("internal")).toContain("Внутренняя ошибка");
    expect(describeImportError("idempotency_conflict")).toContain(
      "уже использован для другого файла",
    );
    expect(describeImportError("operation_pending")).toContain("тот же ключ идемпотентности");
    expect(describeImportError("something_else")).toBe(
      "Не удалось обработать импорт. Попробуйте ещё раз.",
    );
    expect(describeImportError(null)).toBe("Не удалось обработать импорт. Попробуйте ещё раз.");
  });

  it("formats report totals and per-row status descriptions", () => {
    const report = sampleReport();
    expect(formatImportTotals(report)).toBe(
      "Всего записей: 3 · успешно: 1 · ошибок: 1 · не обработано: 1",
    );
    const rows = report.rows;
    expect(describeImportRowStatus(rows[0]!)).toBe(
      "Строка 1: импортировано утверждение 0199f0a0-0000-7000-8000-000000009001",
    );
    expect(describeImportRowStatus(rows[1]!)).toBe("Строка 2: Ошибка");
    expect(describeImportRowStatus(rows[2]!)).toBe("Строка 3: Не обработано");
  });
});
