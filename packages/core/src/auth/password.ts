import { hash, verify, type Algorithm } from "@node-rs/argon2";
import {
  ARGON2_MEMORY_COST_KIB,
  ARGON2_OUTPUT_LENGTH,
  ARGON2_PARALLELISM,
  ARGON2_TIME_COST,
} from "@stalcraft/shared";

// @node-rs/argon2 exposes `Algorithm` as an ambient const enum; use the
// numeric value with a type-only import so it works under isolatedModules.
const ARGON2ID = 2 as Algorithm;

export const ARGON2_OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: ARGON2_MEMORY_COST_KIB,
  timeCost: ARGON2_TIME_COST,
  parallelism: ARGON2_PARALLELISM,
  outputLen: ARGON2_OUTPUT_LENGTH,
} as const;

export async function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(encodedHash: string, password: string): Promise<boolean> {
  try {
    return await verify(encodedHash, password);
  } catch {
    // Malformed/unsupported hash must fail closed.
    return false;
  }
}

let dummyHashPromise: Promise<string> | null = null;

function getDummyPasswordHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword("stalcraft-dummy-password-for-timing-equalization");
  }
  return dummyHashPromise;
}

/**
 * Performs an Argon2id verification against a dummy hash so that a request
 * for a non-existent account takes roughly the same time as a wrong password
 * (reduces email enumeration via timing).
 */
export async function verifyDummyPassword(password: string): Promise<void> {
  await verifyPassword(await getDummyPasswordHash(), password);
}
