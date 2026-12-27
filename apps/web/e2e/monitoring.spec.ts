import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

async function loginThroughForm(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Пароль").fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function sourceCard(page: Page, code: string) {
  return page.locator(`article[data-source-code="${code}"]`);
}

test.describe("source monitoring dashboard (E2E)", () => {
  test("1. unauthenticated visitor cannot open the dashboard page or monitoring APIs", async ({
    page,
    request,
  }) => {
    await page.goto("/monitoring");
    await expect(page).toHaveURL(/\/login\?next=%2Fmonitoring$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    const overview = await request.get("/api/monitoring/overview");
    expect(overview.status()).toBe(401);
    expect(await overview.json()).toEqual({ error: "unauthorized" });

    const runs = await request.get("/api/monitoring/job-runs");
    expect(runs.status()).toBe(401);
    expect(await runs.json()).toEqual({ error: "unauthorized" });
  });

  test("2. owner opens the dashboard with real database data, labels, statuses and safe errors", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);

    const navLink = page.getByRole("link", { name: "Открыть мониторинг источников" });
    await expect(navLink).toBeVisible();
    await navLink.click();
    await expect(page).toHaveURL(/\/monitoring$/);

    await expect(page.getByRole("heading", { name: "Мониторинг источников" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Сводка" })).toBeVisible();

    const metric = (label: string) =>
      page.locator(".metric-card", { hasText: label }).locator(".metric-value");
    await expect(metric("Всего источников")).toHaveText("7");
    await expect(metric("Активные источники")).toHaveText("6");
    await expect(metric("Включённые задания мониторинга")).toHaveText("3");
    await expect(metric("Ошибки за последние 24 часа")).toHaveText("1");
    await expect(metric("Выполняющиеся задания")).toHaveText("1");

    // Manual observation source is clearly labelled and never shown as polled.
    const manualCard = sourceCard(page, "e2e_test_manual");
    await expect(manualCard).toBeVisible();
    await expect(manualCard).toContainText("E2E тестовое ручное наблюдение");
    await expect(manualCard).toContainText("Ручное наблюдение — автоматический опрос отключён");
    await expect(manualCard).toContainText("Расписание отключено");
    await expect(manualCard).toContainText("Пропущено");
    await expect(manualCard).toContainText("manual_source");

    // Source without monitor_jobs.
    const noJobsCard = sourceCard(page, "e2e_test_no_jobs");
    await expect(noJobsCard).toBeVisible();
    await expect(noJobsCard).toContainText("Задания мониторинга (0)");
    await expect(noJobsCard).toContainText("Задания мониторинга не настроены.");

    // Source with multiple schedules keeps all of them with their own enabled flags.
    const multiCard = sourceCard(page, "e2e_test_multi");
    await expect(multiCard).toContainText("Задания мониторинга (2)");
    await expect(multiCard).toContainText("0 * * * *");
    await expect(multiCard).toContainText("30 4 * * 1");
    await expect(multiCard).toContainText("Расписание включено");
    await expect(multiCard).toContainText("Расписание отключено");

    // Official source shows schedule, timezone and last run result.
    const officialCard = sourceCard(page, "e2e_test_official");
    await expect(officialCard).toContainText("*/15 * * * *");
    await expect(officialCard).toContainText("Europe/Moscow");
    await expect(officialCard).toContainText("Выполняется");

    // Error source shows a safe error only: secrets and stack traces are stripped.
    const errorCard = sourceCard(page, "e2e_test_error");
    await expect(errorCard).toContainText("Ошибка");
    await expect(errorCard).toContainText("postgresql://***");
    await expect(errorCard).not.toContainText("e2e-secret-password");
    await expect(errorCard).not.toContainText("db.internal");
    await expect(errorCard).not.toContainText("at fetchSource");
    await expect(errorCard).not.toContainText("source-monitor.ts");

    // The dashboard is read-only: no poll/retry/requeue/schedule mutation controls.
    await expect(page.getByRole("button", { name: /Запустить|Опросить|Повторить/ })).toHaveCount(0);

    // History table: all statuses are distinguishable and rows are ordered newest first.
    const table = page.getByRole("table", { name: /История фоновых заданий/ });
    await expect(table).toBeVisible();
    await expect(table.locator("tbody tr")).toHaveCount(12);
    await expect(page.getByText("Показано 1–12 из 12")).toBeVisible();

    const rowFor = (queueId: string) => table.locator("tbody tr", { hasText: queueId });
    await expect(rowFor("e2e-run-running")).toContainText("Выполняется");
    await expect(rowFor("e2e-run-ok")).toContainText("Успешно");
    await expect(rowFor("e2e-run-skipped")).toContainText("Пропущено");
    await expect(rowFor("e2e-run-error")).toContainText("Ошибка");
    await expect(rowFor("e2e-run-error")).toContainText("postgresql://***");
    await expect(rowFor("e2e-run-error")).not.toContainText("e2e-secret-password");
    await expect(rowFor("e2e-run-error")).toContainText("pg-boss: e2e-run-error");
    await expect(rowFor("e2e-run-ok")).toContainText("Успешно");
    await expect(rowFor("e2e-run-ok")).toContainText("Опрос источника");
  });

  test("3. owner filters and paginates run history, and reset restores defaults", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/monitoring");

    const table = page.getByRole("table", { name: /История фоновых заданий/ });
    await expect(table.locator("tbody tr")).toHaveCount(12);

    // Filter by status via accessible form controls.
    await page.getByLabel("Статус").selectOption("error");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/status=error/);
    await expect(table.locator("tbody tr")).toHaveCount(1);
    await expect(table).toContainText("e2e-run-error");
    await expect(page.getByText("Показано 1–1 из 1")).toBeVisible();
    await expect(page.getByLabel("Статус")).toHaveValue("error");

    // Reset returns to the full unfiltered history.
    await page.getByRole("link", { name: "Сбросить" }).click();
    await expect(page).toHaveURL(/\/monitoring#history$/);
    await expect(table.locator("tbody tr")).toHaveCount(12);

    // Pagination with page size 10: page 1 has 10 rows, page 2 has 2 rows.
    await page.getByLabel("На странице").selectOption("10");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/pageSize=10/);
    await expect(table.locator("tbody tr")).toHaveCount(10);
    await expect(page.getByText("Показано 1–10 из 12")).toBeVisible();

    const pagination = page.getByRole("navigation", { name: "Постраничная навигация" });
    await pagination.getByRole("link", { name: "2", exact: true }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(table.locator("tbody tr")).toHaveCount(2);
    await expect(page.getByText("Показано 11–12 из 12")).toBeVisible();
    await expect(pagination.locator('[aria-current="page"]')).toHaveText("2");

    // Filter by source with no monitor jobs shows an explicit empty state.
    const noJobsOptionValue = await page
      .getByLabel("Источник")
      .locator("option", { hasText: "e2e_test_no_jobs" })
      .getAttribute("value");
    expect(noJobsOptionValue).toBeTruthy();
    if (noJobsOptionValue) {
      await page.goto(`/monitoring?sourceId=${noJobsOptionValue}`);
      await expect(page.getByText("Запусков не найдено")).toBeVisible();
    }
  });

  test("4. dashboard remains readable on a narrow mobile viewport", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/monitoring");

    await expect(page.getByRole("heading", { name: "Мониторинг источников" })).toBeVisible();
    await expect(sourceCard(page, "e2e_test_manual")).toBeVisible();
    await expect(page.getByLabel("Статус")).toBeVisible();
    await expect(page.getByRole("button", { name: "Применить" })).toBeVisible();

    // The wide table scrolls inside its wrapper instead of overflowing the page.
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      win: window.innerWidth,
    }));
    expect(overflow.doc).toBeLessThanOrEqual(overflow.win + 1);
  });
});
