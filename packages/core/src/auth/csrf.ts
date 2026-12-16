import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CSRF_TTL_SECONDS } from "@stalcraft/shared";

export class AuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigurationError";
  }
}

/** Returns the signing secret; fails closed if it is missing or too short. */
export function getAuthSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.AUTH_SECRET?.trim();
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new AuthConfigurationError(
      "AUTH_SECRET is not set or is shorter than 32 bytes. Generate one with: node -e \"console.log(require('node:crypto').randomBytes(32).toString('base64url'))\"",
    );
  }
  return secret;
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
}

export interface CreateCsrfTokenOptions {
  now?: Date;
  ttlSeconds?: number;
}

/** Creates a stateless HMAC-SHA256 signed CSRF token: `<expires>.<nonce>.<signature>`. */
export function createCsrfToken(secret: string, options: CreateCsrfTokenOptions = {}): string {
  const now = options.now ?? new Date();
  const ttl = options.ttlSeconds ?? CSRF_TTL_SECONDS;
  const expiresAt = Math.floor(now.getTime() / 1000) + ttl;
  const nonce = randomBytes(18).toString("base64url");
  const payload = `${expiresAt}.${nonce}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyCsrfToken(
  secret: string,
  token: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!token || token.length > 512) {
    return false;
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return false;
  }
  const [expiresRaw, nonce, signature] = parts;
  if (!expiresRaw || !nonce || !signature || nonce.length < 16) {
    return false;
  }
  const expiresAt = Number(expiresRaw);
  if (!Number.isSafeInteger(expiresAt)) {
    return false;
  }
  const payload = `${expiresRaw}.${nonce}`;
  const expected = sign(payload, secret);
  const providedBuffer = Buffer.from(signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (
    providedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    return false;
  }
  return expiresAt > Math.floor(now.getTime() / 1000);
}
