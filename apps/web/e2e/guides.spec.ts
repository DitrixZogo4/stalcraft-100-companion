import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

async function login(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(E2E_OWNER_EMAIL);
  await page.getByLabel("Пароль").fill(E2E_OWNER_PASSWORD);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test.describe("published guide pages and search (E2E)", () => {
  test("unauthenticated visitors cannot access guide pages or APIs", async ({ page, request }) => {
    await page.goto("/guides");
    await expect(page).toHaveURL(/\/login\?next=%2Fguides$/);
    await page.goto("/guides/private-guide");
    await expect(page).toHaveURL(/\/login\?next=%2Fguides%2Fprivate-guide$/);
    const invalidSlug = await request.get("/guides/not_a_valid_slug");
    expect(invalidSlug.status()).toBe(404);

    const list = await request.get("/api/guides");
    expect(list.status()).toBe(401);
    expect(list.headers()["cache-control"]).toBe("no-store");
    expect(await list.json()).toEqual({ error: "unauthorized" });
    const exactVersion = await request.get("/api/guides/private-guide/versions/1");
    expect(exactVersion.status()).toBe(401);
    expect(exactVersion.headers()["cache-control"]).toBe("no-store");
    expect(await exactVersion.json()).toEqual({ error: "unauthorized" });
  });

  test("owner searches published snapshots and switches immutable versions", async ({ page }) => {
    await login(page);
    const csrfToken = await page.locator('input[type="hidden"]').first().inputValue();
    const sourceResponse = await page.request.get("/api/sources");
    expect(sourceResponse.status()).toBe(200);
    const sourcePayload = (await sourceResponse.json()) as {
      items: Array<{ id: string; code: string }>;
    };
    const source = sourcePayload.items.find((item) => item.code === "manual_owner_observation");
    expect(source).toBeTruthy();
    if (!source) return;

    const slug = "e2e-guide-version-switch";
    const title = "E2E маршрут к старому мосту";
    const created = await page.request.post("/api/guides", {
      data: {
        csrfToken,
        slug,
        title,
        guideType: "walkthrough",
        factionId: null,
        sideScope: "stalker",
      },
    });
    expect(created.status()).toBe(201);

    const versions = [
      { summary: "Первый маршрут", note: "Ключ находится у старого моста." },
      { summary: "Исправленный маршрут", note: "Ключ находится у северного входа." },
    ];
    for (const [index, version] of versions.entries()) {
      const versionNo = index + 1;
      const snapshot = {
        schemaVersion: 1,
        title,
        summary: version.summary,
        gameVersion: "1.0",
        items: [
          {
            position: 0,
            itemType: "note",
            title: "Местонахождение ключа",
            note: version.note,
          },
        ],
      };
      const draft = await page.request.post("/api/guides/" + slug + "/versions", {
        data: {
          csrfToken,
          sourceId: source.id,
          gameVersionId: null,
          changeEventId: null,
          changeSummary: version.summary,
          contentSnapshot: snapshot,
          items: [{ itemType: "note", note: version.note }],
        },
      });
      expect(draft.status()).toBe(201);
      const review = await page.request.post(
        "/api/guides/" + slug + "/versions/" + versionNo + "/review",
        { data: { csrfToken } },
      );
      expect(review.status()).toBe(200);
      const publish = await page.request.post(
        "/api/guides/" + slug + "/versions/" + versionNo + "/publish",
        { data: { csrfToken } },
      );
      expect(publish.status()).toBe(200);
    }

    await page.goto("/guides?q=северного+входа");
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await page.getByRole("link", { name: title }).click();
    await expect(page).toHaveURL(new RegExp("/guides/" + slug + "$"));
    await expect(page.getByText("Ключ находится у северного входа.")).toBeVisible();

    await page.goto("/guides/" + slug + "?version=1");
    await expect(page.getByText("Ключ находится у старого моста.")).toBeVisible();
    await expect(page.getByRole("status")).toContainText("историческую версию");
    await expect(page.getByLabel("Версия гайда")).toHaveValue("1");

    const repeatedVersion = await page.request.get("/guides/" + slug + "?version=1&version=2");
    expect(repeatedVersion.status()).toBe(404);
    const malformedVersion = await page.request.get("/guides/" + slug + "?version=1.0");
    expect(malformedVersion.status()).toBe(404);
  });
});
