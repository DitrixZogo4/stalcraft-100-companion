import { expect, test } from "@playwright/test";
import {
  E2E_OWNER_DISPLAY_NAME,
  E2E_OWNER_EMAIL,
  E2E_OWNER_PASSWORD,
  E2E_SESSION_COOKIE_NAME,
} from "./constants.ts";

async function loginThroughForm(
  page: import("@playwright/test").Page,
  email: string,
  password: string,
): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Пароль").fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
}

test.describe("owner authentication (E2E)", () => {
  test("1. unauthenticated visitor is redirected from the protected home to /login", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();
    await expect(page.locator('form[action="/api/auth/login"]')).toBeVisible();
  });

  test("2. /login opens and contains the required fields", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    const email = page.getByLabel("Email");
    await expect(email).toBeVisible();
    await expect(email).toHaveAttribute("type", "email");
    await expect(email).toHaveAttribute("name", "email");
    await expect(email).toBeEditable();

    const password = page.getByLabel("Пароль");
    await expect(password).toBeVisible();
    await expect(password).toHaveAttribute("type", "password");
    await expect(password).toHaveAttribute("name", "password");
    await expect(password).toBeEditable();

    const submit = page.getByRole("button", { name: "Войти" });
    await expect(submit).toBeVisible();
    await expect(submit).toBeEnabled();

    // CSRF token is rendered as a hidden field; registration UI is absent.
    const csrf = page.locator('form[action="/api/auth/login"] input[name="csrfToken"]');
    await expect(csrf).toHaveAttribute("type", "hidden");
    await expect(csrf).not.toHaveValue("");
    await expect(page.getByText("Аккаунт владельца ещё не создан")).toHaveCount(0);
  });

  test("3. wrong credentials do not create an authenticated session", async ({ page, context }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, "Wrong-E2E-Password-000");

    await expect(page).toHaveURL(/\/login\?error=invalid$/);
    await expect(page.locator("p.form-error")).toHaveText("Неверный email или пароль.");
    await expect(page.getByRole("button", { name: "Войти" })).toBeVisible();

    const cookies = await context.cookies();
    expect(cookies.find((cookie) => cookie.name === E2E_SESSION_COOKIE_NAME)).toBeUndefined();

    // The protected home is still inaccessible after a failed login.
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    const me = await context.request.get("/api/auth/me");
    expect(me.status()).toBe(401);
  });

  test("4-5. correct credentials log in and grant access to the protected home", async ({
    page,
    context,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "STALCRAFT 100% Companion" })).toBeVisible();
    await expect(page.getByText(`Вы вошли как ${E2E_OWNER_DISPLAY_NAME}`)).toBeVisible();
    await expect(page.getByText(`(${E2E_OWNER_EMAIL})`)).toBeVisible();
    await expect(page.getByRole("button", { name: "Выйти" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Статус разработки" })).toBeVisible();

    const cookies = await context.cookies();
    const sessionCookie = cookies.find((cookie) => cookie.name === E2E_SESSION_COOKIE_NAME);
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe("Lax");

    const me = await context.request.get("/api/auth/me");
    expect(me.status()).toBe(200);
    const meBody = (await me.json()) as { account: { email: string; displayName: string } };
    expect(meBody.account.email).toBe(E2E_OWNER_EMAIL);
    expect(meBody.account.displayName).toBe(E2E_OWNER_DISPLAY_NAME);

    // Reloading keeps the session and the protected page accessible.
    await page.reload();
    await expect(page.getByRole("heading", { name: "STALCRAFT 100% Companion" })).toBeVisible();

    // Visiting /login with an active session redirects to the home page.
    await page.goto("/login");
    await expect(page).toHaveURL(/\/$/);
  });

  test("6-7. logout terminates the session and the protected home is inaccessible again", async ({
    page,
    context,
  }) => {
    await loginThroughForm(page, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("button", { name: "Выйти" })).toBeVisible();

    await page.getByRole("button", { name: "Выйти" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();

    const cookies = await context.cookies();
    expect(cookies.find((cookie) => cookie.name === E2E_SESSION_COOKIE_NAME)).toBeUndefined();

    const meAfterLogout = await context.request.get("/api/auth/me");
    expect(meAfterLogout.status()).toBe(401);

    // The protected home is inaccessible again after logout.
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole("heading", { name: "Вход владельца" })).toBeVisible();
    await expect(page.locator('form[action="/api/auth/login"]')).toBeVisible();
  });

  test("8. public /api/health returns the expected result with the test database available", async ({
    request,
  }) => {
    const response = await request.get("/api/health");
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });
});
