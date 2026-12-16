import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  getDatabaseUrl,
  loadLocalEnv,
} from "@stalcraft/db/client";
import { bootstrapOwner, OwnerAlreadyExistsError } from "../auth/owner.ts";
import { bootstrapOwnerInputSchema } from "../auth/validation.ts";

async function askLine(question: string): Promise<string> {
  const rl = createInterface({ input, output });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function askHidden(question: string): Promise<string> {
  if (!input.isTTY) {
    return (await askLine(question)).trim();
  }
  const rl = createInterface({ input, output, terminal: true });
  const mutable = rl as unknown as { _writeToOutput: (str: string) => void };
  mutable._writeToOutput = () => {};
  output.write(question);
  try {
    const answer = await rl.question("");
    output.write("\n");
    return answer;
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  let email = process.env.OWNER_EMAIL?.trim() ?? "";
  let password = process.env.OWNER_PASSWORD ?? "";
  const displayName = process.env.OWNER_DISPLAY_NAME?.trim() || undefined;

  if (!email) {
    email = await askLine("Email владельца: ");
  }
  if (!password) {
    password = await askHidden("Пароль владельца (не отображается): ");
  }

  const parsed = bootstrapOwnerInputSchema.safeParse({ email, password, displayName });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    console.error(
      JSON.stringify({
        service: "stalcraft-auth",
        event: "bootstrap_failed",
        code: "VALIDATION_ERROR",
        issues,
      }),
    );
    process.exitCode = 1;
    return;
  }

  const databaseUrl = getDatabaseUrl();
  const client = createDbClient(databaseUrl);
  try {
    const info = await checkConnection(client);
    assertPostgres18(info);
    const result = await bootstrapOwner(client, {
      email: parsed.data.email,
      password: parsed.data.password,
      ...(parsed.data.displayName !== undefined ? { displayName: parsed.data.displayName } : {}),
    });
    console.log(
      JSON.stringify({
        service: "stalcraft-auth",
        event: "bootstrap",
        status: "created",
        accountId: result.accountId,
        email: result.email,
      }),
    );
  } catch (error) {
    if (error instanceof OwnerAlreadyExistsError) {
      console.error(
        JSON.stringify({
          service: "stalcraft-auth",
          event: "bootstrap_failed",
          code: "OWNER_ALREADY_EXISTS",
          message: "Аккаунт владельца уже существует; bootstrap закрыт.",
        }),
      );
      process.exitCode = 1;
      return;
    }
    console.error(
      JSON.stringify({
        service: "stalcraft-auth",
        event: "bootstrap_failed",
        code: "INTERNAL_ERROR",
      }),
    );
    process.exitCode = 1;
  } finally {
    await closeDbClient(client);
  }
}

main().catch(() => {
  console.error(
    JSON.stringify({ service: "stalcraft-auth", event: "bootstrap_failed", code: "UNEXPECTED" }),
  );
  process.exitCode = 1;
});
