import { defineConfig, devices } from "@playwright/test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_AUTH_SECRET, E2E_DEFAULT_PORT } from "./e2e/constants.ts";

const webDir = fileURLToPath(new URL(".", import.meta.url));

function loadRootEnv(): void {
  for (const candidate of [join(webDir, "../../.env"), join(webDir, ".env")]) {
    try {
      process.loadEnvFile(candidate);
    } catch {
      // Missing env file is fine; CI provides variables explicitly.
    }
  }
}

function resolveE2eDatabaseUrl(): string {
  loadRootEnv();
  const raw = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!raw) {
    throw new Error(
      "TEST_DATABASE_URL is required for E2E tests (disposable PostgreSQL 18 database ending with _test).",
    );
  }
  const name = new URL(raw).pathname.replace(/^\//, "");
  if (!/_test$/.test(name)) {
    throw new Error(`E2E tests require a *_test database, got "${name}".`);
  }
  return raw;
}

const port = Number(process.env.E2E_PORT ?? E2E_DEFAULT_PORT);
// Next.js builds absolute redirects from its own origin (`localhost`), so the
// browser must use the same host as the redirect target; otherwise the
// host-only session cookie set on one host is not sent to the other.
const baseURL = `http://localhost:${port}`;
const databaseUrl = resolveE2eDatabaseUrl();

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: `node node_modules/next/dist/bin/next start -p ${port} -H 127.0.0.1`,
    cwd: webDir,
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: E2E_AUTH_SECRET,
      AUTH_TRUSTED_PROXY_IP_HEADER: "",
    },
  },
});
