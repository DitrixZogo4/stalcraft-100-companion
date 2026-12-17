import { describe, expect, it } from "vitest";
import { getTestDatabaseUrl } from "../helpers.ts";

describe("test database safety guard (worker integration)", () => {
  it("requires TEST_DATABASE_URL and refuses any database not ending in _test", () => {
    expect(() => getTestDatabaseUrl({})).toThrow(/TEST_DATABASE_URL is not set/);
    expect(() => getTestDatabaseUrl({ TEST_DATABASE_URL: "   " })).toThrow(
      /TEST_DATABASE_URL is not set/,
    );

    expect(() =>
      getTestDatabaseUrl({ TEST_DATABASE_URL: "postgresql://postgres@127.0.0.1:5432/stalcraft" }),
    ).toThrow(/\*_test database/);
    expect(() =>
      getTestDatabaseUrl({
        TEST_DATABASE_URL: "postgresql://postgres@127.0.0.1:5432/stalcraft_prod",
      }),
    ).toThrow(/\*_test database/);

    expect(
      getTestDatabaseUrl({
        TEST_DATABASE_URL: "postgresql://postgres@127.0.0.1:5432/stalcraft_worker_test",
      }),
    ).toBe("postgresql://postgres@127.0.0.1:5432/stalcraft_worker_test");
  });
});
