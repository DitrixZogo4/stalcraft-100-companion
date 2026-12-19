import { describe, expect, it } from "vitest";
import type { SourceFetchConfigSummary, SourcesListQuery } from "@stalcraft/core";
import {
  CREATABLE_SOURCE_TYPES,
  SOURCE_STATUS_LABELS,
  SOURCE_TIER_OPTIONS,
  buildSnapshotHistoryHref,
  buildSourcesHref,
  describeSnapshotPreview,
  describeSourceIssue,
  formatFetchConfigSummary,
  formatIssueLine,
  formatSnapshotHttpStatus,
  formatSourceStatus,
} from "../../lib/sources/format.ts";

const DEFAULT_QUERY: SourcesListQuery = {
  search: null,
  status: "all",
  page: 1,
  pageSize: 20,
};

describe("sources formatting helpers (unit)", () => {
  it("offers only non-reserved source types for ordinary sources", () => {
    expect(CREATABLE_SOURCE_TYPES).not.toContain("owner_observation");
    expect(CREATABLE_SOURCE_TYPES).toContain("official_site");
    expect(CREATABLE_SOURCE_TYPES).toContain("other");
    expect(CREATABLE_SOURCE_TYPES).toHaveLength(8);
    expect(SOURCE_TIER_OPTIONS).toEqual([0, 1, 2, 3, 4]);
  });

  it("formats source statuses and labels", () => {
    expect(formatSourceStatus(true)).toBe("Активен");
    expect(formatSourceStatus(false)).toBe("Неактивен");
    expect(SOURCE_STATUS_LABELS).toEqual({
      all: "Все источники",
      active: "Активные",
      inactive: "Неактивные",
    });
    expect(formatSnapshotHttpStatus(200)).toBe("HTTP 200");
  });

  it("builds /sources URLs preserving filters and omitting defaults", () => {
    expect(buildSourcesHref(DEFAULT_QUERY)).toBe("/sources");
    expect(buildSourcesHref({ ...DEFAULT_QUERY, search: "official feed" })).toBe(
      "/sources?search=official+feed",
    );
    expect(buildSourcesHref({ ...DEFAULT_QUERY, status: "active" })).toBe("/sources?status=active");
    expect(buildSourcesHref({ ...DEFAULT_QUERY, page: 3 })).toBe("/sources?page=3");
    expect(buildSourcesHref({ ...DEFAULT_QUERY, pageSize: 50 })).toBe("/sources?pageSize=50");
    expect(
      buildSourcesHref({
        search: "wiki",
        status: "inactive",
        page: 2,
        pageSize: 10,
      }),
    ).toBe("/sources?search=wiki&status=inactive&page=2&pageSize=10");
    expect(
      buildSourcesHref({ search: "wiki", status: "active", page: 2, pageSize: 50 }, { page: 1 }),
    ).toBe("/sources?search=wiki&status=active&pageSize=50");
  });

  it("builds snapshot history URLs with pagination and anchor", () => {
    const sourceId = "0199f0a0-0000-7000-8000-000000000001";
    expect(buildSnapshotHistoryHref(sourceId, { page: 1, pageSize: 20 })).toBe(
      `/sources/${sourceId}#snapshots`,
    );
    expect(buildSnapshotHistoryHref(sourceId, { page: 2, pageSize: 20 })).toBe(
      `/sources/${sourceId}?page=2#snapshots`,
    );
    expect(buildSnapshotHistoryHref(sourceId, { page: 2, pageSize: 10 })).toBe(
      `/sources/${sourceId}?page=2&pageSize=10#snapshots`,
    );
    expect(buildSnapshotHistoryHref(sourceId, { page: 2, pageSize: 10 }, { page: 1 })).toBe(
      `/sources/${sourceId}?pageSize=10#snapshots`,
    );
  });

  it("formats fetch config summary without exposing header values", () => {
    const summary: SourceFetchConfigSummary = {
      adapter: "feed",
      manual: false,
      timeoutMs: 5000,
      maxResponseBytes: 2048,
      maxRedirects: 3,
      rateLimitPerMinute: 30,
      headerCount: 2,
    };
    expect(formatFetchConfigSummary(summary)).toEqual([
      { key: "adapter", label: "Адаптер", value: "feed" },
      { key: "manual", label: "Ручное наблюдение", value: "нет" },
      { key: "timeoutMs", label: "Таймаут", value: "5000 мс" },
      { key: "maxResponseBytes", label: "Максимум ответа", value: "2048 байт" },
      { key: "maxRedirects", label: "Максимум редиректов", value: "3" },
      { key: "rateLimitPerMinute", label: "Лимит запросов в минуту", value: "30" },
      { key: "headerCount", label: "Заголовков", value: "2" },
    ]);
    const serialized = JSON.stringify(formatFetchConfigSummary(summary));
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("Bearer");

    expect(
      formatFetchConfigSummary({
        adapter: null,
        manual: true,
        timeoutMs: null,
        maxResponseBytes: null,
        maxRedirects: null,
        rateLimitPerMinute: null,
        headerCount: 0,
      }),
    ).toEqual([
      { key: "adapter", label: "Адаптер", value: "не задан" },
      { key: "manual", label: "Ручное наблюдение", value: "да" },
      { key: "timeoutMs", label: "Таймаут", value: "—" },
      { key: "maxResponseBytes", label: "Максимум ответа", value: "—" },
      { key: "maxRedirects", label: "Максимум редиректов", value: "—" },
      { key: "rateLimitPerMinute", label: "Лимит запросов в минуту", value: "—" },
      { key: "headerCount", label: "Заголовков", value: "0" },
    ]);
  });

  it("describes bounded snapshot previews", () => {
    expect(
      describeSnapshotPreview({
        preview: null,
        previewTruncated: false,
        normalizedTextLength: null,
      }),
    ).toBe("Нормализованный текст отсутствует.");
    expect(
      describeSnapshotPreview({
        preview: "short text",
        previewTruncated: false,
        normalizedTextLength: 10,
      }),
    ).toBe("Длина нормализованного текста: 10 символов.");
    expect(
      describeSnapshotPreview({
        preview: "A".repeat(400),
        previewTruncated: true,
        normalizedTextLength: 1000,
      }),
    ).toBe("Показаны первые 400 символов из 1000.");
    expect(
      describeSnapshotPreview({
        preview: "abc",
        previewTruncated: true,
        normalizedTextLength: null,
      }),
    ).toBe("Показаны первые 3 символов из 3.");
  });

  it("translates validation issue codes with a message fallback and path prefix", () => {
    expect(describeSourceIssue({ code: "invalid_tier", message: "fallback" })).toBe(
      "Уровень доверия должен быть целым числом от 0 до 4.",
    );
    expect(describeSourceIssue({ code: "some_new_code", message: "Fallback message" })).toBe(
      "Fallback message",
    );
    expect(formatIssueLine({ path: "tier", code: "invalid_tier", message: "fallback" })).toBe(
      "tier: Уровень доверия должен быть целым числом от 0 до 4.",
    );
    expect(formatIssueLine({ path: "", code: "empty_patch", message: "fallback" })).toBe(
      "Нет изменений для сохранения.",
    );
    expect(
      formatIssueLine({
        path: "fetchConfig.headers.Host",
        code: "forbidden_header",
        message: "fallback",
      }),
    ).toBe(
      "fetchConfig.headers.Host: Этот HTTP-заголовок управляется клиентом и не может быть переопределён.",
    );
  });
});
