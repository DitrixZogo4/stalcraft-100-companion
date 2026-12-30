import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

async function login(page: Page): Promise<string> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(E2E_OWNER_EMAIL);
  await page.getByLabel("Пароль").fill(E2E_OWNER_PASSWORD);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
  const token = await page.locator('input[type="hidden"]').first().inputValue();
  expect(token.length).toBeGreaterThan(20);
  return token;
}

test.describe("character profiles and playthroughs (E2E)", () => {
  test("unauthenticated visitors cannot access character pages or APIs", async ({ page, request }) => {
    await page.goto("/characters");
    await expect(page).toHaveURL(/\/login\?next=%2Fcharacters$/);
    const list = await request.get("/api/characters");
    expect(list.status()).toBe(401);
    expect(list.headers()["cache-control"]).toBe("no-store");
    expect(await list.json()).toEqual({ error: "unauthorized" });
  });

  test("owner creates a profile, manages playthrough history and archives it", async ({ page }) => {
    const csrfToken = await login(page);
    const name = "T-401 E2E " + Date.now();

    const created = await page.request.post("/api/characters", {
      data: { csrfToken, name, side: "stalker", notes: "Персонаж для E2E." },
    });
    expect(created.status()).toBe(201);
    const createdBody = (await created.json()) as { character: { id: string; name: string } };
    expect(createdBody.character.name).toBe(name);
    const characterId = createdBody.character.id;

    await page.goto("/characters");
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
    await page.getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp("/characters/" + characterId + "$"));
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();

    const first = await page.request.post("/api/characters/" + characterId + "/playthroughs", {
      data: { csrfToken, title: "Основной маршрут", guideVersionId: null },
    });
    expect(first.status()).toBe(201);
    const firstBody = (await first.json()) as { playthrough: { id: string; isActive: boolean } };
    expect(firstBody.playthrough.isActive).toBe(true);

    const duplicate = await page.request.post("/api/characters/" + characterId + "/playthroughs", {
      data: { csrfToken, title: "Дублирующий маршрут", guideVersionId: null },
    });
    expect(duplicate.status()).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "playthrough_already_active" });

    const finished = await page.request.post(
      "/api/characters/" + characterId + "/playthroughs/" + firstBody.playthrough.id + "/finish",
      { data: { csrfToken } },
    );
    expect(finished.status()).toBe(200);
    expect(await finished.json()).toMatchObject({
      playthrough: { isActive: false, title: "Основной маршрут" },
    });

    const second = await page.request.post("/api/characters/" + characterId + "/playthroughs", {
      data: { csrfToken, title: "После перерыва", guideVersionId: null },
    });
    expect(second.status()).toBe(201);

    const archived = await page.request.post("/api/characters/" + characterId + "/archive", {
      data: { csrfToken, archived: true },
    });
    expect(archived.status()).toBe(200);
    const activeList = await page.request.get("/api/characters");
    expect((await activeList.json()).items).toEqual([]);
    const archivedList = await page.request.get("/api/characters?archived=true");
    expect((await archivedList.json()).items).toEqual([
      expect.objectContaining({ id: characterId, isArchived: true, playthroughCount: 2 }),
    ]);

    const restored = await page.request.post("/api/characters/" + characterId + "/archive", {
      data: { csrfToken, archived: false },
    });
    expect(restored.status()).toBe(200);
    await page.goto("/characters/" + characterId);
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(page.getByText("Основной маршрут", { exact: true })).toBeVisible();
    await expect(page.getByText("После перерыва", { exact: true })).toBeVisible();
  });
});
