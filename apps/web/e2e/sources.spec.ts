import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

async function loginThroughForm(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Пароль").fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function sourceRow(page: Page, code: string) {
  return page.locator(`tr[data-source-code="${code}"]`);
}

test.describe("sources registry CRUD and snapshot history (E2E)", () => {
  test("1. unauthenticated visitor is denied the sources page and APIs", async ({
    page,
    request,
  }) => {
    await page.goto("/sources");
    await expect(page).toHaveURL(/\/login\?next=%2Fsources$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    await page.goto("/sources/new");
    await expect(page).toHaveURL(/\/login\?next=%2Fsources%2Fnew$/);

    const list = await request.get("/api/sources");
    expect(list.status()).toBe(401);
    expect(await list.json()).toEqual({ error: "unauthorized" });

    const create = await request.post("/api/sources", {
      data: {
        code: "e2e_unauthorized_source",
        title: "Unauthorized",
        url: "https://example.invalid/unauthorized",
        sourceType: "other",
      },
    });
    expect(create.status()).toBe(401);
    expect(await create.json()).toEqual({ error: "unauthorized" });

    const patch = await request.patch("/api/sources/0199f0a0-0000-7000-8000-000000002101", {
      data: { title: "Unauthorized patch" },
    });
    expect(patch.status()).toBe(401);
    expect(await patch.json()).toEqual({ error: "unauthorized" });

    const snapshots = await request.get(
      "/api/sources/0199f0a0-0000-7000-8000-000000002101/snapshots",
    );
    expect(snapshots.status()).toBe(401);
    expect(await snapshots.json()).toEqual({ error: "unauthorized" });
  });

  test("2. owner creates, searches, opens, edits, activates, deactivates a source and sees snapshot history states", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);

    const navLink = page.getByRole("link", { name: "Открыть реестр источников" });
    await expect(navLink).toBeVisible();
    await navLink.click();
    await expect(page).toHaveURL(/\/sources$/);
    await expect(page.getByRole("heading", { name: "Источники", exact: true })).toBeVisible();

    // Seeded protected manual source and synthetic fixtures are visible in the registry.
    const table = page.getByRole("table", { name: /Реестр источников/ });
    await expect(table).toBeVisible();
    const protectedRow = sourceRow(page, "manual_owner_observation");
    await expect(protectedRow).toBeVisible();
    await expect(protectedRow).toContainText("Защищённый источник");
    await expect(protectedRow).toContainText("Ручное наблюдение владельца");
    await expect(protectedRow).toContainText("Активен");
    await expect(sourceRow(page, "e2e_test_official")).toBeVisible();

    // Search by code filters the registry; reset restores the full list.
    await page.getByLabel("Поиск по названию или коду").fill("e2e_test_official");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/search=e2e_test_official/);
    await expect(sourceRow(page, "e2e_test_official")).toBeVisible();
    await expect(sourceRow(page, "e2e_test_error")).toHaveCount(0);
    await page.getByRole("link", { name: "Сбросить" }).click();
    await expect(page).toHaveURL(/\/sources$/);
    await expect(sourceRow(page, "e2e_test_error")).toBeVisible();

    // The inactive filter includes the protected EXBO source seed.
    await page.getByLabel("Состояние").selectOption("inactive");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/status=inactive/);
    const inactiveExboRow = sourceRow(page, "stalzone_item_database_github");
    await expect(inactiveExboRow).toBeVisible();
    await expect(inactiveExboRow).toContainText("EXBO: база предметов STALZONE (GitHub)");
    await expect(inactiveExboRow).toContainText("Защищённый источник");
    await expect(inactiveExboRow).toContainText("Неактивен");
    await page.getByRole("link", { name: "Сбросить" }).first().click();
    await expect(page).toHaveURL(/\/sources$/);

    // Open the create form from the registry.
    await page.getByRole("link", { name: "Добавить источник" }).first().click();
    await expect(page).toHaveURL(/\/sources\/new$/);
    await expect(page.getByRole("heading", { name: "Добавить источник" })).toBeVisible();

    // Server-side validation is surfaced in the form (reserved manual seed code).
    await page.getByLabel("Код источника").fill("manual_owner_observation");
    await page.getByLabel("Название").fill("E2E созданный источник");
    await page.getByLabel("URL источника").fill("https://example.invalid/e2e-created");
    await page.getByLabel("Тип источника").selectOption("official_news");
    await page.getByLabel("Уровень доверия").selectOption("2");
    await page.getByLabel("Заметка о лицензии (необязательно)").fill("E2E заметка");
    await page
      .getByLabel(/Настройки загрузки fetchConfig/)
      .fill('{"adapter":"http","timeoutMs":15000}');
    await page.getByRole("button", { name: "Создать источник" }).click();
    await expect(page.locator(".form-error")).toContainText("Проверьте заполнение формы");
    await expect(page.locator(".form-error")).toContainText("manual_owner_observation");

    // Fix the code and create the source; it opens in the safe inactive state.
    await page.getByLabel("Код источника").fill("e2e_created_source");
    await page.getByRole("button", { name: "Создать источник" }).click();
    await expect(page).toHaveURL(/\/sources\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { name: "E2E созданный источник" })).toBeVisible();
    await expect(page.getByText("e2e_created_source", { exact: true }).first()).toBeVisible();
    await expect(page.locator(".monitoring-header .badge", { hasText: "Неактивен" })).toBeVisible();
    await expect(page.getByText("https://example.invalid/e2e-created")).toBeVisible();
    await expect(page.getByText("S2", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("E2E заметка")).toBeVisible();
    await expect(page.getByText("Настройки загрузки (безопасная сводка)")).toBeVisible();

    // Newly created source has an empty read-only snapshot history.
    await expect(page.getByRole("heading", { name: "История снимков (0)" })).toBeVisible();
    await expect(page.getByText("Снимков ещё нет")).toBeVisible();
    await expect(page.getByRole("button", { name: /Удалить/ })).toHaveCount(0);

    // Edit allowed fields via the form.
    await page.getByLabel("Название").fill("E2E обновлённый источник");
    await page.getByLabel("URL источника").fill("https://example.invalid/e2e-updated");
    await page.getByLabel("Тип источника").selectOption("wiki");
    await page.getByLabel("Уровень доверия").selectOption("0");
    await page.getByLabel("Заметка о лицензии (необязательно)").fill("");
    await page.getByRole("button", { name: "Сохранить изменения" }).click();
    await expect(page.getByText("Изменения сохранены.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "E2E обновлённый источник" })).toBeVisible();
    await expect(page.getByText("https://example.invalid/e2e-updated")).toBeVisible();
    await expect(page.getByText("S0", { exact: true }).first()).toBeVisible();

    // Activate the source, then deactivate it with explicit confirmation.
    await page.getByRole("button", { name: "Активировать источник" }).click();
    await expect(page.getByText("Источник активирован.")).toBeVisible();
    await expect(
      page.locator(".monitoring-header .badge", { hasText: "Активен" }).first(),
    ).toBeVisible();

    await page.getByRole("button", { name: "Деактивировать источник" }).click();
    const confirmGroup = page.getByRole("group", {
      name: "Подтверждение деактивации источника",
    });
    await expect(confirmGroup).toBeVisible();
    await expect(confirmGroup).toContainText("Деактивировать источник?");
    await confirmGroup.getByRole("button", { name: "Отмена" }).click();
    await expect(confirmGroup).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Деактивировать источник" })).toBeVisible();

    await page.getByRole("button", { name: "Деактивировать источник" }).click();
    await page.getByRole("button", { name: "Подтвердить деактивацию" }).click();
    await expect(page.getByText("Источник деактивирован.")).toBeVisible();
    await expect(page.locator(".monitoring-header .badge", { hasText: "Неактивен" })).toBeVisible();

    // The deactivated source is still present in the registry (no physical delete).
    await page.getByRole("link", { name: "← Реестр источников" }).click();
    await expect(page).toHaveURL(/\/sources$/);
    await page.getByLabel("Поиск по названию или коду").fill("e2e_created_source");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/search=e2e_created_source/);
    const createdRow = sourceRow(page, "e2e_created_source");
    await expect(createdRow).toBeVisible();
    await expect(createdRow).toContainText("E2E обновлённый источник");
    await expect(createdRow).toContainText("Неактивен");
    await createdRow.getByRole("link", { name: "Открыть" }).click();
    await expect(page.getByRole("heading", { name: "E2E обновлённый источник" })).toBeVisible();
    await expect(page.getByText("Снимков ещё нет")).toBeVisible();

    // Protected manual seed: clearly marked and offers no edit/deactivate controls.
    await page.goto("/sources?search=manual_owner_observation");
    await protectedRow.getByRole("link", { name: "Открыть" }).click();
    await expect(page.getByText("Защищённый источник manual_owner_observation")).toBeVisible();
    await expect(
      page.getByText("Редактирование и деактивация в интерфейсе недоступны"),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Деактивировать источник" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Активировать источник" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Сохранить изменения" })).toHaveCount(0);
    await expect(page.getByLabel("Название")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "История снимков (0)" })).toBeVisible();
    await expect(page.getByText("Снимков ещё нет")).toBeVisible();
  });

  test("3. sources registry and source card remain usable on a narrow mobile viewport", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/sources");

    await expect(page.getByRole("heading", { name: "Источники", exact: true })).toBeVisible();
    await expect(page.getByLabel("Поиск по названию или коду")).toBeVisible();
    await expect(page.getByLabel("Состояние")).toBeVisible();
    await expect(page.getByRole("button", { name: "Применить" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Добавить источник" }).first()).toBeVisible();

    // The wide table scrolls inside its wrapper instead of overflowing the page.
    const listOverflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      win: window.innerWidth,
    }));
    expect(listOverflow.doc).toBeLessThanOrEqual(listOverflow.win + 1);

    await page.goto("/sources?search=e2e_test_official");
    const row = sourceRow(page, "e2e_test_official");
    await expect(row).toBeVisible();
    await row.getByRole("link", { name: "Открыть" }).click();
    await expect(
      page.getByRole("heading", { name: "E2E тестовый официальный источник" }),
    ).toBeVisible();
    await expect(page.getByLabel("Название")).toBeVisible();
    await expect(page.getByRole("button", { name: "Сохранить изменения" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Деактивировать источник" })).toBeVisible();

    const detailOverflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      win: window.innerWidth,
    }));
    expect(detailOverflow.doc).toBeLessThanOrEqual(detailOverflow.win + 1);
  });
});
