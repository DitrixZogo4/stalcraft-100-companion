import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

async function loginThroughForm(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(E2E_OWNER_EMAIL);
  await page.getByLabel("Пароль").fill(E2E_OWNER_PASSWORD);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function createQuest(page: Page, slug: string, title: string): Promise<void> {
  await page.goto("/quests");
  const form = page.locator("form").filter({ has: page.locator('input[name="slug"]') });
  await form.locator('input[name="slug"]').fill(slug);
  await form.locator('input[name="title"]').fill(title);
  await form.locator('select[name="questType"]').selectOption("main");
  await form.locator('select[name="sourceId"]').selectOption({ index: 0 });
  await form.getByRole("button", { name: "Создать задание" }).click();
  await expect(page).toHaveURL(/\/quests\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
}

test.describe("quests and dependency editor (E2E)", () => {
  test("unauthenticated visitors cannot access quest pages or APIs", async ({ page, request }) => {
    await page.goto("/quests");
    await expect(page).toHaveURL(/\/login\?next=%2Fquests$/);
    const list = await request.get("/api/quests");
    expect(list.status()).toBe(401);
    expect(list.headers()["cache-control"]).toBe("no-store");
    expect(await list.json()).toEqual({ error: "unauthorized" });
    const create = await request.post("/api/quests", {
      data: {
        slug: "e2e-unauthorized-quest",
        questType: "main",
        title: "Unauthorised",
        sourceId: "0199f0a0-0000-7000-8000-000000000001",
      },
    });
    expect(create.status()).toBe(401);
  });

  test("owner creates quests, steps, conditions, rewards, revisions and a cycle-free chain", async ({
    page,
  }) => {
    await loginThroughForm(page);

    const slugA = "e2e-quest-alpha";
    const slugB = "e2e-quest-beta";
    const titleA = "E2E Quest Alpha";
    const titleB = "E2E Quest Beta";

    await createQuest(page, slugA, titleA);
    const questAUrl = page.url();
    const questAId = questAUrl.split("/").pop()!;

    const stepForm = page.locator("form").filter({ has: page.locator('input[name="stepKey"]') });
    await stepForm.locator('input[name="stepKey"]').fill("talk-to-quartermaster");
    await stepForm.locator('input[name="title"]').fill("Talk to quartermaster");
    await stepForm
      .locator('textarea[name="description"]')
      .fill("Go to the quartermaster and ask about the route.");
    await stepForm.locator('select[name="stepType"]').selectOption("talk");
    await stepForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await stepForm.getByRole("button", { name: "Добавить шаг" }).click();
    await expect(page.getByRole("heading", { name: /1\. Talk to quartermaster/ })).toBeVisible();

    const conditionForm = page
      .locator("form")
      .filter({ has: page.locator('input[name="conditionKey"]') });
    await conditionForm.locator('input[name="conditionKey"]').fill("has-access-pass");
    await conditionForm.locator('select[name="conditionType"]').selectOption("has_item");
    await conditionForm.locator('textarea[name="params"]').fill('{"itemSlug":"access-pass"}');
    await conditionForm
      .locator('input[name="description"]')
      .fill("An access pass must be present.");
    await conditionForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await conditionForm.getByRole("button", { name: "Добавить условие" }).click();
    await expect(page.getByText("has-access-pass", { exact: true })).toBeVisible();

    const rewardForm = page
      .locator("form")
      .filter({ has: page.locator('input[name="rewardKey"]') });
    await rewardForm.locator('input[name="rewardKey"]').fill("quest-currency");
    await rewardForm.locator('select[name="rewardType"]').selectOption("currency");
    await rewardForm.locator('input[name="amount"]').fill("250");
    await rewardForm.locator('input[name="note"]').fill("Currency for completion.");
    await rewardForm.locator('input[name="isOptimal"]').check();
    await rewardForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await rewardForm.getByRole("button", { name: "Добавить награду" }).click();
    await expect(page.getByText("quest-currency", { exact: true })).toBeVisible();
    await expect(page.getByText(/currency.*250/i)).toBeVisible();

    await page
      .locator("details")
      .filter({ hasText: "Добавить новую ревизию шага" })
      .locator("summary")
      .click();
    const stepRevision = page
      .locator("details")
      .filter({ hasText: "Добавить новую ревизию шага" })
      .locator("form");
    await stepRevision.locator('input[name="title"]').fill("Talk to the revised quartermaster");
    await stepRevision.locator('textarea[name="description"]').fill("Updated step description.");
    await stepRevision.locator('input[name="changeSummary"]').fill("E2E correction");
    await stepRevision.getByRole("button", { name: "Сохранить новую ревизию" }).click();
    await expect(page.getByText(/Сохранена новая ревизия/)).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /Talk to the revised quartermaster/ }),
    ).toBeVisible();

    await createQuest(page, slugB, titleB);
    const questBUrl = page.url();
    const questBId = questBUrl.split("/").pop()!;

    await page.goto(questAUrl);
    const edgeForm = page.locator("form").filter({ has: page.locator('select[name="toQuestId"]') });
    await edgeForm.locator('select[name="toQuestId"]').selectOption(questBId);
    await edgeForm.locator('select[name="relation"]').selectOption("prerequisite");
    await edgeForm.locator('textarea[name="condition"]').fill('{"faction":"stalker"}');
    await edgeForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await edgeForm.getByRole("button", { name: "Добавить связь" }).click();
    await expect(page.getByRole("link", { name: slugB })).toBeVisible();

    await page.goto(questBUrl);
    const reverseEdgeForm = page
      .locator("form")
      .filter({ has: page.locator('select[name="toQuestId"]') });
    await reverseEdgeForm.locator('select[name="toQuestId"]').selectOption(questAId);
    await reverseEdgeForm.locator('select[name="relation"]').selectOption("unlocks");
    await reverseEdgeForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await reverseEdgeForm.getByRole("button", { name: "Добавить связь" }).click();
    await expect(page.getByRole("status")).toContainText("dependency_cycle");

    await page.goto("/quests");
    await expect(page.getByText(titleA, { exact: true })).toBeVisible();
    await expect(page.getByText(titleB, { exact: true })).toBeVisible();
    expect(questAId).not.toBe(questBId);
  });
});
