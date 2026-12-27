import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

async function login(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(E2E_OWNER_EMAIL);
  await page.getByLabel("Пароль").fill(E2E_OWNER_PASSWORD);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test.describe("dialogue editor (E2E)", () => {
  test("dialogue pages and APIs remain owner-only", async ({ page, request }) => {
    await page.goto("/dialogues");
    await expect(page).toHaveURL(/\/login\?next=%2Fdialogues$/);
    const list = await request.get("/api/dialogues");
    expect(list.status()).toBe(401);
    expect(list.headers()["cache-control"]).toBe("no-store");
    expect(await list.json()).toEqual({ error: "unauthorized" });
    const create = await request.post("/api/dialogues", {
      data: {
        nodeKey: "unauthorized",
        speaker: "npc",
        text: "Should not be created.",
        position: 0,
        sourceId: "0199f0a0-0000-7000-8000-000000000101",
      },
    });
    expect(create.status()).toBe(401);
  });

  test("owner creates a dialogue tree with options and consequences", async ({ page }) => {
    await login(page);
    await page.goto("/dialogues");

    const createForm = page.locator("form").filter({ has: page.locator('input[name="nodeKey"]') });
    await createForm.locator('input[name="nodeKey"]').fill("e2e-dialogue-intro");
    await createForm.locator('select[name="speaker"]').selectOption("npc");
    await createForm.locator('input[name="npcName"]').fill("E2E Quartermaster");
    await createForm.locator('textarea[name="text"]').fill("Welcome. Do you need anything?");
    await createForm.locator('input[name="position"]').fill("0");
    await createForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await createForm.getByRole("button", { name: "Создать диалог" }).click();

    await expect(page).toHaveURL(/\/dialogues\/[0-9a-f-]+$/);
    const dialogueUrl = page.url();
    await expect(page.getByText("e2e-dialogue-intro", { exact: true })).toBeVisible();

    const nextNodeForm = page
      .locator("form")
      .filter({ has: page.locator('input[name="nodeKey"]') });
    await nextNodeForm.locator('input[name="nodeKey"]').fill("e2e-dialogue-next");
    await nextNodeForm.locator('select[name="speaker"]').selectOption("npc");
    await nextNodeForm.locator('input[name="npcName"]').fill("E2E Quartermaster");
    await nextNodeForm.locator('textarea[name="text"]').fill("I have a task for you.");
    await nextNodeForm.locator('input[name="position"]').fill("1");
    await nextNodeForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await nextNodeForm.getByRole("button", { name: "Добавить узел" }).click();
    await expect(page.getByText("Узел · e2e-dialogue-next", { exact: true })).toBeVisible();

    // Nodes are displayed in saved position order; intro is the first node.
    // Node order follows the saved position field in the dialogue tree.
    const introNode = page.locator(".dialogue-node-card").first();
    // Open the disclosure before filling its form; hidden controls are not interactable.
    const optionDetails = introNode
      .locator("details")
      .filter({ hasText: "Добавить вариант ответа" });
    await optionDetails.locator("summary").click();
    const optionForm = optionDetails.locator("form");
    await optionForm.locator('input[name="optionKey"]').fill("e2e-ask-about-task");
    await optionForm.locator('textarea[name="text"]').fill("Do you have any work?");
    await optionForm.locator('input[name="position"]').fill("0");
    await optionForm
      .locator('select[name="nextNodeId"]')
      .selectOption({ label: "e2e-dialogue-next · I have a task for you." });
    await optionForm.locator('textarea[name="requirement"]').fill('{"faction":"stalker"}');
    await optionForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await optionForm.getByRole("button", { name: "Добавить вариант" }).click();
    await expect(page.getByText("e2e-ask-about-task", { exact: true })).toBeVisible();
    await expect(page.locator(".dialogue-option-text")).toHaveText("Do you have any work?");
    await expect(page.getByText(/Не рекомендован/)).toBeVisible();

    const optionCard = page
      .locator(".dialogue-option-card")
      .filter({ hasText: "e2e-ask-about-task" });
    const consequenceDetails = optionCard
      .locator("details")
      .filter({ hasText: "Добавить последствие" });
    await consequenceDetails.locator("summary").click();
    const consequenceForm = consequenceDetails.locator("form");
    await consequenceForm.locator('input[name="consequenceKey"]').fill("e2e-reputation");
    await consequenceForm.locator('select[name="consequenceType"]').selectOption("reputation");
    await consequenceForm
      .locator('textarea[name="description"]')
      .fill("Reputation increases by 25 points.");
    await consequenceForm.locator('textarea[name="params"]').fill('{"amount":25}');
    await consequenceForm.locator('select[name="isPositive"]').selectOption("true");
    await consequenceForm.locator('select[name="sourceId"]').selectOption({ index: 0 });
    await consequenceForm.getByRole("button", { name: "Добавить последствие" }).click();
    await expect(page.getByText("e2e-reputation", { exact: true })).toBeVisible();
    await expect(
      optionCard
        .locator(".dialogue-consequence-row")
        .filter({ hasText: "e2e-reputation" })
        .locator("span"),
    ).toContainText("Reputation increases by 25 points.");

    const response = await page.request.get(dialogueUrl.replace("/dialogues/", "/api/dialogues/"));
    expect(response.status()).toBe(200);
    const payload = (await response.json()) as {
      dialogue: {
        nodes: Array<{
          nodeKey: string;
          options: Array<{
            optionKey: string;
            revision: { isRecommended: boolean } | null;
            consequences: Array<{ consequenceKey: string }>;
          }>;
        }>;
      };
    };
    const first = payload.dialogue.nodes.find((node) => node.nodeKey === "e2e-dialogue-intro");
    expect(first?.options[0]?.optionKey).toBe("e2e-ask-about-task");
    expect(first?.options[0]?.revision?.isRecommended).toBe(false);
    expect(first?.options[0]?.consequences[0]?.consequenceKey).toBe("e2e-reputation");

    await page.goto("/dialogues");
    await expect(page.getByRole("heading", { name: "Диалоговые деревья" })).toBeVisible();
    const dialogueRow = page
      .locator(".dialogue-table tbody tr")
      .filter({ hasText: "Welcome. Do you need anything?" });
    await expect(dialogueRow).toBeVisible();
    await expect(dialogueRow.locator("td").nth(1)).toContainText(
      "Welcome. Do you need anything?",
    );
    await expect(dialogueRow.locator("td").nth(2)).toHaveText("2");
    await expect(dialogueRow.locator("td").nth(3)).toHaveText("1");
  });
});
