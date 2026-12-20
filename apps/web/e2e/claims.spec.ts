import { expect, test, type Page } from "@playwright/test";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

const REVIEW_CLAIM_ID = "0199f0a0-0000-7000-8000-000000002601";
const COMMUNITY_CLAIM_ID = "0199f0a0-0000-7000-8000-000000002602";
const OFFICIAL_EVIDENCE_ID = "0199f0a0-0000-7000-8000-000000002701";
const WIKI_EVIDENCE_ID = "0199f0a0-0000-7000-8000-000000002702";

async function loginThroughForm(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Пароль").fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function claimRow(page: Page, claimId: string) {
  return page.locator(`tr[data-claim-id="${claimId}"]`);
}

test.describe("claims owner review, evidence and history (E2E)", () => {
  test("1. unauthenticated visitor is denied the claims UI and review APIs", async ({
    page,
    request,
  }) => {
    await page.goto("/claims");
    await expect(page).toHaveURL(/\/login\?next=%2Fclaims$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    await page.goto(`/claims/${REVIEW_CLAIM_ID}`);
    await expect(page).toHaveURL(new RegExp(`/login\\?next=%2Fclaims%2F${REVIEW_CLAIM_ID}$`));
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    const history = await request.get(`/api/claims/${REVIEW_CLAIM_ID}/history`);
    expect(history.status()).toBe(401);
    expect(history.headers()["cache-control"]).toBe("no-store");
    expect(await history.json()).toEqual({ error: "unauthorized" });

    const review = await request.post(`/api/claims/${REVIEW_CLAIM_ID}/review`, {
      data: {
        decision: "confirm",
        confidence: "verified_official",
        reason: "E2E unauthorized attempt should never be saved.",
        evidenceIds: [OFFICIAL_EVIDENCE_ID],
        criteriaConfirmed: true,
      },
    });
    expect(review.status()).toBe(401);
    expect(review.headers()["cache-control"]).toBe("no-store");
    expect(await review.json()).toEqual({ error: "unauthorized" });
  });

  test("2. owner filters claims, inspects evidence and performs a recorded review with history", async ({
    page,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);

    const navLink = page.getByRole("link", { name: "Открыть ревью утверждений" });
    await expect(navLink).toBeVisible();
    await navLink.click();
    await expect(page).toHaveURL(/\/claims$/);
    await expect(page.getByRole("heading", { name: "Утверждения (claims)" })).toBeVisible();

    const table = page.getByRole("table", { name: /Утверждения/ });
    await expect(table).toBeVisible();
    const reviewRow = claimRow(page, REVIEW_CLAIM_ID);
    const communityRow = claimRow(page, COMMUNITY_CLAIM_ID);
    await expect(reviewRow).toBeVisible();
    await expect(reviewRow).toContainText("e2e.claims.review_target");
    await expect(reviewRow).toContainText("Не подтверждено");
    await expect(reviewRow).toContainText("Требует ревью");
    await expect(communityRow).toBeVisible();
    await expect(communityRow).toContainText("e2e.claims.community_marker");
    await expect(communityRow).toContainText("Подтверждено сообществом");

    // Filter by confidence.
    await page.getByLabel("Статус достоверности").selectOption("community");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/confidence=community/);
    await expect(communityRow).toBeVisible();
    await expect(reviewRow).toHaveCount(0);
    await page.getByRole("link", { name: "Сбросить" }).click();
    await expect(page).toHaveURL(/\/claims$/);
    await expect(reviewRow).toBeVisible();

    // Filter by subject type.
    await page.getByLabel("Тип субъекта").selectOption("item_revision_id");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/subjectType=item_revision_id/);
    await expect(reviewRow).toBeVisible();
    await expect(communityRow).toBeVisible();
    await page.getByLabel("Тип субъекта").selectOption("quest_revision_id");
    await page.getByRole("button", { name: "Применить" }).click();
    await expect(page).toHaveURL(/subjectType=quest_revision_id/);
    await expect(page.getByText("Утверждения не найдены")).toBeVisible();
    await page.getByRole("link", { name: "Сбросить фильтры" }).click();
    await expect(page).toHaveURL(/\/claims$/);
    await expect(reviewRow).toBeVisible();

    // Open the claim card.
    await reviewRow.getByRole("link", { name: "Открыть" }).click();
    await expect(page).toHaveURL(new RegExp(`/claims/${REVIEW_CLAIM_ID}$`));
    await expect(
      page.getByRole("heading", { name: "e2e.claims.review_target", exact: true }),
    ).toBeVisible();

    const header = page.locator(".monitoring-header");
    await expect(header.locator('[data-confidence="unconfirmed"]')).toBeVisible();
    await expect(header.locator('[data-needs-review="true"]')).toBeVisible();
    await expect(page.locator(".claim-flag")).toContainText("E2E needs_review fixture reason");
    await expect(page.locator(".claim-value")).toContainText("E2E тестовый предмет");

    // Evidence: source metadata, quote, locator and snapshot summary are shown;
    // raw storage keys and fetch secrets never reach the page.
    await expect(page.getByRole("heading", { name: "Доказательства (2)" })).toBeVisible();
    const officialCard = page.locator(`[data-evidence-id="${OFFICIAL_EVIDENCE_ID}"]`);
    const wikiCard = page.locator(`[data-evidence-id="${WIKI_EVIDENCE_ID}"]`);
    await expect(officialCard).toBeVisible();
    await expect(officialCard).toContainText("E2E тестовый официальный источник");
    await expect(officialCard).toContainText("e2e_test_official");
    await expect(officialCard).toContainText("Уровень S0");
    await expect(officialCard).toContainText(
      "https://example.invalid/e2e-fixture#evidence-official",
    );
    await expect(officialCard).toContainText("E2E fixture official quote");
    await expect(officialCard).toContainText("E2E locator official");
    await expect(officialCard).toContainText("e2e-fixture-hash-official");
    await expect(wikiCard).toBeVisible();
    await expect(wikiCard).toContainText("E2E тестовый источник без заданий");
    await expect(wikiCard).toContainText("Уровень S2");
    await expect(wikiCard).toContainText("E2E fixture wiki quote");
    await expect(wikiCard).toContainText("e2e-fixture-hash-wiki");
    const body = page.locator("body");
    await expect(body).not.toContainText("raw/e2e-fixture/secret-claims-official");
    await expect(body).not.toContainText("raw/e2e-fixture/secret-claims-wiki");
    await expect(body).not.toContainText("e2e-fixture-secret");

    // History starts empty.
    await expect(page.getByRole("heading", { name: "История решений (0)" })).toBeVisible();
    await expect(page.getByText("Решений ревью ещё не было")).toBeVisible();

    // A policy violation is surfaced clearly and writes nothing.
    const form = page.getByRole("form", { name: "Форма административного ревью" });
    await expect(form).toBeVisible();
    await page.getByLabel("Целевой статус достоверности").selectOption("verified_official");
    await page.locator(`#review-evidence-${WIKI_EVIDENCE_ID}`).check();
    await page.locator("#review-criteria-confirmed").check();
    await page
      .getByLabel("Причина решения (обязательно)")
      .fill("E2E ошибочная попытка: выбран только источник S2 для официального статуса.");
    await page.getByRole("button", { name: "Сохранить решение ревью" }).click();
    await expect(page.locator(".form-error")).toBeVisible();
    await expect(page.locator(".form-error")).toContainText("SOURCES.md");
    await expect(header.locator('[data-confidence="unconfirmed"]')).toBeVisible();
    await expect(page.getByRole("heading", { name: "История решений (0)" })).toBeVisible();

    // Correct review: confirm verified_official with the S0 evidence and a new value.
    await page.locator(`#review-evidence-${WIKI_EVIDENCE_ID}`).uncheck();
    await page.locator(`#review-evidence-${OFFICIAL_EVIDENCE_ID}`).check();
    await page
      .getByLabel("Новое значение value (JSON, необязательно)")
      .fill(JSON.stringify({ fixture: true, name: "E2E тестовый предмет", verified: true }));
    await page
      .getByLabel("Причина решения (обязательно)")
      .fill("E2E проверка: официальный источник S0 подтверждает значение.");
    await page.getByRole("button", { name: "Сохранить решение ревью" }).click();
    await expect(page.locator(".form-success")).toContainText("Решение сохранено");
    await expect(header.locator('[data-confidence="verified_official"]')).toBeVisible();
    // needs_review is not cleared automatically.
    await expect(header.locator('[data-needs-review="true"]')).toBeVisible();
    await expect(page.locator(".claim-flag")).toBeVisible();
    await expect(page.locator(".claim-value")).toContainText('"verified": true');
    await expect(page.getByRole("heading", { name: "История решений (1)" })).toBeVisible();
    const historyCards = page.locator("[data-history-id]");
    await expect(historyCards).toHaveCount(1);
    await expect(historyCards.first()).toContainText("E2E Владелец");
    await expect(historyCards.first()).toContainText(
      "E2E проверка: официальный источник S0 подтверждает значение.",
    );
    await expect(historyCards.first()).toContainText("Не подтверждено");
    await expect(historyCards.first()).toContainText("Подтверждено официально");

    // Second review: community status and an explicit needs_review close.
    await page.getByLabel("Целевой статус достоверности").selectOption("community");
    await page.locator(`#review-evidence-${WIKI_EVIDENCE_ID}`).check();
    await page.locator("#review-criteria-confirmed").check();
    await page.locator("#review-no-contradiction-confirmed").check();
    await page.locator("#review-clear-needs-review").check();
    await page
      .getByLabel("Причина решения (обязательно)")
      .fill("E2E повторное ревью: источник S2, вопрос needs_review закрыт.");
    await page.getByRole("button", { name: "Сохранить решение ревью" }).click();
    await expect(page.locator(".form-success")).toContainText("Решение сохранено");
    await expect(header.locator('[data-confidence="community"]')).toBeVisible();
    await expect(header.locator('[data-needs-review="false"]')).toBeVisible();
    await expect(page.locator(".claim-flag")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "История решений (2)" })).toBeVisible();
    await expect(historyCards).toHaveCount(2);
    await expect(historyCards.first()).toContainText(
      "E2E повторное ревью: источник S2, вопрос needs_review закрыт.",
    );
    await expect(historyCards.first()).toContainText("Подтверждено сообществом");
    await expect(historyCards.nth(1)).toContainText(
      "E2E проверка: официальный источник S0 подтверждает значение.",
    );
  });

  test("3. claims list and review card remain usable on a narrow mobile viewport", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await page.goto("/claims");
    await expect(page.getByRole("heading", { name: "Утверждения (claims)" })).toBeVisible();
    await expect(claimRow(page, REVIEW_CLAIM_ID)).toBeVisible();

    await page.goto(`/claims/${REVIEW_CLAIM_ID}`);
    await expect(
      page.getByRole("heading", { name: "e2e.claims.review_target", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Доказательства (2)" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Сохранить решение ревью" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "История решений (2)" })).toBeVisible();
  });
});
