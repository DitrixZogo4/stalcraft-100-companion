import { z } from "zod";
import {
  GUIDE_ITEM_TYPES,
  GUIDE_SIDE_SCOPES,
  GUIDE_TYPES,
  type GuideCreateInput,
  type GuideDraftVersionInput,
  type GuideValidationIssue,
  type GuideValidationResult,
} from "./types.ts";

const uuidSchema = z.string().uuid();
const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const nullableText = (max: number) =>
  z.string().trim().max(max).nullable().optional().default(null);

const guideCreateSchema = z
  .object({
    slug: slugSchema,
    title: z.string().trim().min(1).max(200),
    guideType: z.enum(GUIDE_TYPES),
    factionId: uuidSchema.nullable().optional().default(null),
    sideScope: z.enum(GUIDE_SIDE_SCOPES).optional().default("any"),
  })
  .strict();

const guideItemSchema = z
  .object({
    itemType: z.enum(GUIDE_ITEM_TYPES),
    questRevisionId: uuidSchema.nullable().optional().default(null),
    questStepRevisionId: uuidSchema.nullable().optional().default(null),
    dialogueOptionRevisionId: uuidSchema.nullable().optional().default(null),
    mapMarkerRevisionId: uuidSchema.nullable().optional().default(null),
    collectibleRevisionId: uuidSchema.nullable().optional().default(null),
    rewardCampaignRevisionId: uuidSchema.nullable().optional().default(null),
    note: nullableText(5_000),
  })
  .strict()
  .superRefine((item, context) => {
    const references = {
      quest: item.questRevisionId,
      quest_step: item.questStepRevisionId,
      dialogue_option: item.dialogueOptionRevisionId,
      map_marker: item.mapMarkerRevisionId,
      collectible: item.collectibleRevisionId,
      reward_campaign: item.rewardCampaignRevisionId,
    };
    const selected = Object.entries(references).filter(([, value]) => value !== null);
    if (item.itemType === "note") {
      if (selected.length !== 0 || !item.note) {
        context.addIssue({
          code: "custom",
          path: ["note"],
          message: "A note item requires text and must not reference a revision.",
        });
      }
      return;
    }
    const expected = item.itemType;
    if (selected.length !== 1 || selected[0]?.[0] !== expected || item.note !== null) {
      context.addIssue({
        code: "custom",
        path: ["itemType"],
        message: "The item type must have exactly its matching revision reference and no note.",
      });
    }
  });

const guideDraftVersionSchema = z
  .object({
    sourceId: uuidSchema,
    gameVersionId: uuidSchema.nullable().optional().default(null),
    changeEventId: uuidSchema.nullable().optional().default(null),
    changeSummary: nullableText(2_000),
    contentSnapshot: z.record(z.string(), z.unknown()),
    contentHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    items: z.array(guideItemSchema).max(1_000),
  })
  .strict();

function validationResult<T>(result: z.ZodSafeParseResult<T>): GuideValidationResult<T> {
  if (result.success) return { success: true, data: result.data };
  const issues: GuideValidationIssue[] = result.error.issues.map((issue) => ({
    path: issue.path.join("."),
    code: issue.code,
    message: issue.message,
  }));
  return { success: false, issues };
}

export function parseGuideCreateInput(value: unknown): GuideValidationResult<GuideCreateInput> {
  return validationResult(guideCreateSchema.safeParse(value));
}

export function parseGuideDraftVersionInput(
  value: unknown,
): GuideValidationResult<GuideDraftVersionInput> {
  const parsed = guideDraftVersionSchema.safeParse(value);
  if (!parsed.success) return validationResult(parsed);
  return { success: true, data: parsed.data as GuideDraftVersionInput };
}
