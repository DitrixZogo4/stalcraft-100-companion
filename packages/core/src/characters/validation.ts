import { z } from "zod";
import {
  CHARACTER_SIDES,
  type CharacterCreateInput,
  type CharacterFactionInput,
  type CharacterUpdateInput,
  type CharacterValidationIssue,
  type CharacterValidationResult,
  type PlaythroughCreateInput,
} from "./types.ts";

const uuidSchema = z.string().uuid();
const nullableNotes = z.string().trim().max(2_000).nullable().optional().default(null);

const characterCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(40),
    side: z.enum(CHARACTER_SIDES),
    notes: nullableNotes,
  })
  .strict();

const characterUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(40).optional(),
    notes: z.string().trim().max(2_000).nullable().optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.notes !== undefined, {
    message: "At least one character field must be supplied.",
  });

const factionSelectionSchema = z
  .object({
    factionId: uuidSchema,
    note: nullableNotes,
  })
  .strict();

const playthroughCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    guideVersionId: uuidSchema.nullable().optional().default(null),
  })
  .strict();

function result<T>(parsed: z.ZodSafeParseResult<T>): CharacterValidationResult<T> {
  if (parsed.success) return { success: true, data: parsed.data };
  const issues: CharacterValidationIssue[] = parsed.error.issues.map((issue) => ({
    path: issue.path.join("."),
    code: issue.code,
    message: issue.message,
  }));
  return { success: false, issues };
}

export function parseCharacterCreateInput(value: unknown): CharacterValidationResult<CharacterCreateInput> {
  return result(characterCreateSchema.safeParse(value));
}

export function parseCharacterUpdateInput(value: unknown): CharacterValidationResult<CharacterUpdateInput> {
  return result(characterUpdateSchema.safeParse(value));
}

export function parseCharacterFactionInput(value: unknown): CharacterValidationResult<CharacterFactionInput> {
  return result(factionSelectionSchema.safeParse(value));
}

export function parsePlaythroughCreateInput(value: unknown): CharacterValidationResult<PlaythroughCreateInput> {
  return result(playthroughCreateSchema.safeParse(value));
}

export function isCharacterUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}
