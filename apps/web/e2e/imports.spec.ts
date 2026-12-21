import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

const OFFICIAL_SOURCE_ID = "0199f0a0-0000-7000-8000-000000002101";
const WIKI_SOURCE_ID = "0199f0a0-0000-7000-8000-000000002103";
const OFFICIAL_SNAPSHOT_ID = "0199f0a0-0000-7000-8000-000000002401";
const WIKI_SNAPSHOT_ID = "0199f0a0-0000-7000-8000-000000002402";
const ITEM_REVISION_ID = "0199f0a0-0000-7000-8000-000000002501";
const MISSING_SOURCE_ID = "0199f0a0-0000-7000-8000-000000002998";
const SECRET_RECORD_VALUE = "e2e-secret-value-must-not-leak";

async function loginThroughForm(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Пароль").fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function importEvidence(
  claimKey: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sourceId: OFFICIAL_SOURCE_ID,
    snapshotId: OFFICIAL_SNAPSHOT_ID,
    url: "https://example.invalid/e2e-fixture#import",
    quote: `E2E import quote ${claimKey}`,
    locator: "E2E import locator",
    seenAt: "2026-01-05T10:00:00.000Z",
    ...overrides,
  };
}

function importRecord(
  claimKey: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    claimKey,
    subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
    value: { fixture: true, claimKey },
    notes: `E2E import note ${claimKey}`,
    evidence: [importEvidence(claimKey)],
    ...overrides,
  };
}

function jsonImportFile(records: unknown[]): string {
  return JSON.stringify({ schemaVersion: 1, kind: "claims", records }, null, 2);
}

async function uploadImportFile(
  page: Page,
  name: string,
  mimeType: string,
  content: string | Buffer,
): Promise<void> {
  const buffer = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  await page.getByLabel("Файл импорта (JSON или YAML)").setInputFiles({
    name,
    mimeType,
    buffer,
  });
}

function previewReport(page: Page) {
  return page.locator('[data-import-report="preview"]');
}

function applyReport(page: Page) {
  return page.locator('[data-import-report="apply"]');
}

const YAML_IMPORT_FILE = [
  "schemaVersion: 1",
  "kind: claims",
  "records:",
  "  - claimKey: e2e.imports.yaml.single",
  "    subject:",
  "      type: item_revision_id",
  `      revisionId: "${ITEM_REVISION_ID}"`,
  "    value:",
  "      fixture: true",
  "      kind: yaml",
  '    notes: "E2E import YAML note"',
  "    evidence:",
  `      - sourceId: "${OFFICIAL_SOURCE_ID}"`,
  `        snapshotId: "${OFFICIAL_SNAPSHOT_ID}"`,
  '        url: "https://example.invalid/e2e-fixture#import-yaml"',
  '        quote: "E2E import YAML quote"',
  "        locator: null",
  '        seenAt: "2026-01-05T10:00:00.000Z"',
].join("\n");

test.describe("claims JSON/YAML importer (E2E, T-204)", () => {
  test("1. unauthenticated visitor is denied the imports UI and import APIs", async ({
    page,
    request,
  }) => {
    await page.goto("/imports");
    await expect(page).toHaveURL(/\/login\?next=%2Fimports$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    const payload = {
      format: "json",
      content: jsonImportFile([importRecord("e2e.imports.unauthorized")]),
    };
    for (const path of ["/api/imports/claims/preview", "/api/imports/claims/apply"]) {
      const response = await request.post(path, { data: payload });
      expect(response.status(), path).toBe(401);
      expect(response.headers()["cache-control"], path).toBe("no-store");
      expect(await response.json(), path).toEqual({ error: "unauthorized" });
    }
  });

  test("2. owner uploads a valid JSON file, previews it and applies the import", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);

    const navLink = page.getByRole("link", { name: "Открыть импорт утверждений" });
    await expect(navLink).toBeVisible();
    await navLink.click();
    await expect(page).toHaveURL(/\/imports$/);
    await expect(page.getByRole("heading", { name: "Импорт утверждений (claims)" })).toBeVisible();

    const form = page.getByRole("form", { name: "Форма импорта утверждений" });
    await expect(form).toBeVisible();
    const previewButton = page.getByRole("button", { name: /Preview/ });
    const applyButton = page.getByRole("button", { name: "Применить импорт" });
    await expect(previewButton).toBeDisabled();
    await expect(applyButton).toBeDisabled();

    const fileContent = jsonImportFile([
      importRecord("e2e.imports.valid.one", {
        value: { fixture: true, name: "E2E импорт один" },
      }),
      importRecord("e2e.imports.valid.two", {
        evidence: [
          importEvidence("e2e.imports.valid.two", {
            sourceId: WIKI_SOURCE_ID,
            snapshotId: WIKI_SNAPSHOT_ID,
            url: "https://example.invalid/e2e-fixture#import-wiki",
          }),
        ],
      }),
    ]);
    await uploadImportFile(page, "e2e-imports-valid.json", "application/json", fileContent);
    await expect(page.locator("[data-import-file-info]")).toContainText("e2e-imports-valid.json");
    await expect(page.getByLabel("Формат файла")).toHaveValue("json");

    // Preview is a dry-run: no claim exists yet, Apply becomes available.
    await previewButton.click();
    const preview = previewReport(page);
    await expect(preview).toBeVisible();
    await expect(
      preview.getByRole("heading", { name: "Результат проверки (Preview)" }),
    ).toBeVisible();
    await expect(preview.locator('[data-import-total="total"]')).toHaveText("2");
    await expect(preview.locator('[data-import-total="succeeded"]')).toHaveText("2");
    await expect(preview.locator('[data-import-total="failed"]')).toHaveText("0");
    await expect(preview.locator('[data-import-total="notProcessed"]')).toHaveText("0");
    await expect(preview.locator('tr[data-import-row="1"]')).toHaveAttribute(
      "data-import-status",
      "success",
    );
    await expect(preview.locator('tr[data-import-row="2"]')).toHaveAttribute(
      "data-import-status",
      "success",
    );
    await expect(preview.locator('tr[data-import-row="1"]')).toContainText(
      "Проверка пройдена; запись ещё не импортирована.",
    );
    await expect(preview.getByText("Ошибок валидации нет.")).toBeVisible();
    await expect(applyButton).toBeEnabled();

    // Explicit owner confirmation is required before Apply.
    let dialogMessage = "";
    page.once("dialog", (dialog) => {
      dialogMessage = dialog.message();
      void dialog.accept();
    });
    await applyButton.click();

    const applied = applyReport(page);
    await expect(applied).toBeVisible();
    expect(dialogMessage).toContain("Импортировать валидные записи: 2 из 2");
    await expect(preview).toHaveCount(0);
    await expect(applied.getByRole("heading", { name: "Итоговый отчёт импорта" })).toBeVisible();
    await expect(applied.locator('[data-import-total="total"]')).toHaveText("2");
    await expect(applied.locator('[data-import-total="succeeded"]')).toHaveText("2");
    await expect(applied.locator('[data-import-total="failed"]')).toHaveText("0");
    await expect(applied.locator('[data-import-total="notProcessed"]')).toHaveText("0");
    await expect(applied.locator('tr[data-import-row="1"]')).toHaveAttribute(
      "data-import-status",
      "success",
    );
    await expect(applied.locator('tr[data-import-row="2"]')).toHaveAttribute(
      "data-import-status",
      "success",
    );
    await expect(applied.locator('tr[data-import-row="1"]')).toContainText("e2e.imports.valid.one");
    await expect(applied.locator('tr[data-import-row="2"]')).toContainText("e2e.imports.valid.two");
    const claimIdPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
    await expect(applied.locator('tr[data-import-row="1"]')).toContainText(claimIdPattern);
    await expect(applied.locator('tr[data-import-row="2"]')).toContainText(claimIdPattern);
    await expect(applied.getByText("Ошибок валидации нет.")).toBeVisible();
    // After Apply the import must be re-previewed before it can be applied again.
    await expect(applyButton).toBeDisabled();

    // The imported claim is a regular unconfirmed claim visible in the claims UI.
    const firstRowLink = applied
      .locator('tr[data-import-row="1"]')
      .getByRole("link", { name: "Открыть утверждение" });
    await expect(firstRowLink).toBeVisible();
    await firstRowLink.click();
    await expect(page).toHaveURL(/\/claims\/[0-9a-f-]{36}$/);
    await expect(
      page.getByRole("heading", { name: "e2e.imports.valid.one", exact: true }),
    ).toBeVisible();
    await expect(page.locator('.monitoring-header [data-confidence="unconfirmed"]')).toBeVisible();
    await expect(page.getByRole("heading", { name: "Доказательства (1)" })).toBeVisible();
    await expect(page.getByText("E2E import quote e2e.imports.valid.one")).toBeVisible();
  });

  test("3. owner sees a per-row report for a mixed file; a bad record does not block valid ones", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/imports");
    await expect(page.getByRole("heading", { name: "Импорт утверждений (claims)" })).toBeVisible();

    const fileContent = jsonImportFile([
      importRecord("e2e.imports.mixed.good"),
      importRecord("e2e.imports.mixed.badconfidence", { confidence: "verified_official" }),
      importRecord("e2e.imports.mixed.missingsource", {
        evidence: [
          importEvidence("e2e.imports.mixed.missingsource", {
            sourceId: MISSING_SOURCE_ID,
            snapshotId: null,
            url: "https://example.invalid/e2e-missing-source",
          }),
        ],
      }),
      importRecord("e2e.imports.mixed.unknownfield", { extraField: SECRET_RECORD_VALUE }),
      importRecord("e2e.imports.mixed.goodtwo", {
        evidence: [
          importEvidence("e2e.imports.mixed.goodtwo", {
            sourceId: WIKI_SOURCE_ID,
            snapshotId: WIKI_SNAPSHOT_ID,
            url: "https://example.invalid/e2e-fixture#import-wiki",
          }),
        ],
      }),
    ]);
    await uploadImportFile(page, "e2e-imports-mixed.json", "application/json", fileContent);
    await expect(page.locator("[data-import-file-info]")).toContainText("e2e-imports-mixed.json");
    await page.getByRole("button", { name: /Preview/ }).click();

    const preview = previewReport(page);
    await expect(preview).toBeVisible();
    await expect(preview.locator('[data-import-total="total"]')).toHaveText("5");
    await expect(preview.locator('[data-import-total="succeeded"]')).toHaveText("2");
    await expect(preview.locator('[data-import-total="failed"]')).toHaveText("3");
    await expect(preview.locator('[data-import-total="notProcessed"]')).toHaveText("0");
    const previewStatuses: Array<[number, string]> = [
      [1, "success"],
      [2, "failed"],
      [3, "failed"],
      [4, "failed"],
      [5, "success"],
    ];
    for (const [rowNumber, status] of previewStatuses) {
      await expect(preview.locator(`tr[data-import-row="${rowNumber}"]`)).toHaveAttribute(
        "data-import-status",
        status,
      );
    }

    // Separate error list: row number, field path, stable code and message.
    const confidenceError = preview.locator(
      '[data-import-error-row="2"][data-import-error-code="confidence_review_required"]',
    );
    await expect(confidenceError).toBeVisible();
    await expect(confidenceError).toContainText("Строка 2");
    await expect(confidenceError).toContainText("поле confidence");
    await expect(confidenceError).toContainText("код confidence_review_required");
    const sourceError = preview.locator(
      '[data-import-error-row="3"][data-import-error-path="evidence[0].sourceId"][data-import-error-code="source_not_found"]',
    );
    await expect(sourceError).toBeVisible();
    await expect(sourceError).toContainText("поле evidence[0].sourceId");
    await expect(sourceError).toContainText("код source_not_found");
    const unknownFieldError = preview.locator(
      '[data-import-error-row="4"][data-import-error-path="extraField"][data-import-error-code="unknown_field"]',
    );
    await expect(unknownFieldError).toBeVisible();
    await expect(unknownFieldError).toContainText("поле extraField");
    await expect(unknownFieldError).toContainText("код unknown_field");
    await expect(preview.locator("[data-import-error-row]")).toHaveCount(3);

    // Record values and secrets are never echoed in the report.
    await expect(page.locator("body")).not.toContainText(SECRET_RECORD_VALUE);

    const applyButton = page.getByRole("button", { name: "Применить импорт" });
    await expect(applyButton).toBeEnabled();
    page.once("dialog", (dialog) => {
      void dialog.accept();
    });
    await applyButton.click();

    const applied = applyReport(page);
    await expect(applied).toBeVisible();
    await expect(applied.locator('[data-import-total="total"]')).toHaveText("5");
    await expect(applied.locator('[data-import-total="succeeded"]')).toHaveText("2");
    await expect(applied.locator('[data-import-total="failed"]')).toHaveText("3");
    await expect(applied.locator('[data-import-total="notProcessed"]')).toHaveText("0");
    for (const [rowNumber, status] of previewStatuses) {
      await expect(applied.locator(`tr[data-import-row="${rowNumber}"]`)).toHaveAttribute(
        "data-import-status",
        status,
      );
    }
    await expect(applied.locator('tr[data-import-row="1"]')).toContainText(
      "e2e.imports.mixed.good",
    );
    await expect(applied.locator('tr[data-import-row="5"]')).toContainText(
      "e2e.imports.mixed.goodtwo",
    );
    await expect(applied.locator('tr[data-import-row="1"]')).toContainText(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    );
    await expect(applied.locator('tr[data-import-row="5"]')).toContainText(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    );
    await expect(applied.locator("[data-import-error-row]")).toHaveCount(3);
    await expect(applied.locator(".form-error")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(SECRET_RECORD_VALUE);

    // Only the two valid records became claims, both unconfirmed.
    await page.goto("/claims");
    await expect(page.getByRole("heading", { name: "Утверждения (claims)" })).toBeVisible();
    const goodRow = page.locator("tr", {
      has: page.getByText("e2e.imports.mixed.good", { exact: true }),
    });
    const goodTwoRow = page.locator("tr", {
      has: page.getByText("e2e.imports.mixed.goodtwo", { exact: true }),
    });
    await expect(goodRow).toBeVisible();
    await expect(goodRow).toContainText("Не подтверждено");
    await expect(goodTwoRow).toBeVisible();
    await expect(goodTwoRow).toContainText("Не подтверждено");
    await expect(page.getByText("e2e.imports.mixed.badconfidence", { exact: true })).toHaveCount(0);
    await expect(page.getByText("e2e.imports.mixed.missingsource", { exact: true })).toHaveCount(0);
    await expect(page.getByText("e2e.imports.mixed.unknownfield", { exact: true })).toHaveCount(0);
  });

  test("4. owner gets file-level validation errors, YAML support and can reset the form", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/imports");
    const previewButton = page.getByRole("button", { name: /Preview/ });
    const applyButton = page.getByRole("button", { name: "Применить импорт" });

    // Oversized file is rejected before any request is sent.
    await uploadImportFile(
      page,
      "e2e-too-big.json",
      "application/json",
      Buffer.alloc(256 * 1024 + 1, "a"),
    );
    await expect(page.locator(".form-error")).toBeVisible();
    await expect(page.locator(".form-error")).toContainText("больше допустимого размера");
    await expect(previewButton).toBeDisabled();
    await expect(applyButton).toBeDisabled();
    await expect(previewReport(page)).toHaveCount(0);

    // Invalid JSON syntax produces a file-level error report from the server.
    await uploadImportFile(page, "e2e-broken.json", "application/json", "{ not valid json");
    await expect(page.locator("[data-import-file-info]")).toContainText("e2e-broken.json");
    await expect(page.locator(".form-error")).toHaveCount(0);
    await previewButton.click();
    await expect(page.locator(".form-error")).toBeVisible();
    await expect(page.locator(".form-error")).toContainText("Файл не прошёл проверку");
    await expect(page.locator(".form-error .form-issues")).toContainText("invalid_file");
    await expect(previewReport(page)).toHaveCount(0);
    await expect(applyReport(page)).toHaveCount(0);
    await expect(applyButton).toBeDisabled();

    // A YAML file is detected by extension and previewed successfully.
    await uploadImportFile(page, "e2e-claims.yaml", "application/yaml", YAML_IMPORT_FILE);
    await expect(page.locator("[data-import-file-info]")).toContainText("e2e-claims.yaml");
    await expect(page.getByLabel("Формат файла")).toHaveValue("yaml");
    await expect(page.locator(".form-error")).toHaveCount(0);
    await previewButton.click();
    const preview = previewReport(page);
    await expect(preview).toBeVisible();
    await expect(preview.locator('[data-import-total="total"]')).toHaveText("1");
    await expect(preview.locator('[data-import-total="succeeded"]')).toHaveText("1");
    await expect(preview.locator('tr[data-import-row="1"]')).toHaveAttribute(
      "data-import-status",
      "success",
    );
    await expect(applyButton).toBeEnabled();

    // Reset clears the file, format and reports.
    await page.getByRole("button", { name: "Сбросить" }).click();
    await expect(page.locator("[data-import-file-info]")).toContainText("Файл не выбран.");
    await expect(page.getByLabel("Формат файла")).toHaveValue("json");
    await expect(previewReport(page)).toHaveCount(0);
    await expect(applyButton).toBeDisabled();
    await expect(previewButton).toBeDisabled();
  });

  test("5. imports page remains usable on a narrow mobile viewport", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/imports");
    await expect(page.getByRole("heading", { name: "Импорт утверждений (claims)" })).toBeVisible();
    await expect(page.getByLabel("Файл импорта (JSON или YAML)")).toBeVisible();
    await expect(page.getByRole("button", { name: /Preview/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Применить импорт" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Сбросить" })).toBeVisible();
  });

  test("6. a lost Apply response keeps the idempotency key across reload and retry does not duplicate claims", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/imports");
    await expect(page.getByRole("heading", { name: "Импорт утверждений (claims)" })).toBeVisible();

    const fileContent = jsonImportFile([
      importRecord("e2e.imports.retry.one", {
        value: { fixture: true, name: "E2E повтор идемпотентности" },
      }),
    ]);

    let applyRequests = 0;
    let firstKey: string | null = null;
    let secondKey: string | null = null;
    let firstServerStatus = 0;
    let firstServerBody: unknown = null;

    await page.route("**/api/imports/claims/apply", async (route) => {
      applyRequests += 1;
      const payload = route.request().postDataJSON() as { idempotencyKey?: unknown };
      const key = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : null;
      if (applyRequests === 1) {
        firstKey = key;
        // The server processes and commits the import, then the response is
        // lost on the way back to the browser.
        const response = await route.fetch();
        firstServerStatus = response.status();
        firstServerBody = await response.json();
        await route.abort("failed");
        return;
      }
      secondKey = key;
      await route.continue();
    });

    async function runPreviewAndApply(): Promise<void> {
      await uploadImportFile(page, "e2e-imports-retry.json", "application/json", fileContent);
      await expect(page.locator("[data-import-file-info]")).toContainText("e2e-imports-retry.json");
      await page.getByRole("button", { name: /Preview/ }).click();
      const preview = previewReport(page);
      await expect(preview).toBeVisible();
      await expect(preview.locator('[data-import-total="succeeded"]')).toHaveText("1");
      const applyButton = page.getByRole("button", { name: "Применить импорт" });
      await expect(applyButton).toBeEnabled();
      page.once("dialog", (dialog) => {
        void dialog.accept();
      });
      await applyButton.click();
    }

    await runPreviewAndApply();

    // First attempt: the browser sees a network error, the import is committed.
    await expect(page.locator(".form-error")).toBeVisible();
    await expect(page.locator(".form-error")).toContainText("Не удалось отправить запрос");
    await expect(applyReport(page)).toHaveCount(0);
    expect(firstServerStatus).toBe(200);
    const firstReport = firstServerBody as { rows?: Array<{ claimId?: string | null }> };
    const committedClaimId = firstReport.rows?.[0]?.claimId ?? null;
    expect(typeof committedClaimId).toBe("string");
    expect(typeof firstKey).toBe("string");

    // The pending operation key is persisted in sessionStorage.
    const storedBeforeReload = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem("stalcraft.imports.pendingApplyOperation.v1");
      return raw === null ? null : (JSON.parse(raw) as { idempotencyKey?: string }).idempotencyKey;
    });
    expect(storedBeforeReload).toBe(firstKey);

    // Reload the page and repeat the same upload/preview/apply: the key survives.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Импорт утверждений (claims)" })).toBeVisible();
    await runPreviewAndApply();

    const applied = applyReport(page);
    await expect(applied).toBeVisible();
    await expect(applied.locator('[data-import-total="total"]')).toHaveText("1");
    await expect(applied.locator('[data-import-total="succeeded"]')).toHaveText("1");
    await expect(applied.locator('[data-import-total="failed"]')).toHaveText("0");
    if (committedClaimId !== null) {
      await expect(applied.locator('tr[data-import-row="1"]')).toContainText(committedClaimId);
    }
    expect(applyRequests).toBe(2);
    expect(secondKey).toBe(firstKey);

    // The operation is closed after the final report: pending key is cleared.
    const storedAfterResult = await page.evaluate(() =>
      window.sessionStorage.getItem("stalcraft.imports.pendingApplyOperation.v1"),
    );
    expect(storedAfterResult).toBeNull();

    // Only one claim exists for the file despite the lost response and retry.
    await page.goto("/claims");
    await expect(page.getByRole("heading", { name: "Утверждения (claims)" })).toBeVisible();
    const claimRows = page.locator("tr", {
      has: page.getByText("e2e.imports.retry.one", { exact: true }),
    });
    await expect(claimRows).toHaveCount(1);
  });
});
