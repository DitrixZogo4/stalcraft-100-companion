import { z } from "zod";
import {
  QUEST_EDGE_RELATIONS,
  QUEST_LIST_DEFAULT_PAGE_SIZE,
  QUEST_LIST_MAX_PAGE,
  QUEST_LIST_MAX_PAGE_SIZE,
  QUEST_LIST_PAGE_SIZES,
  QUEST_SIDE_SCOPES,
  QUEST_STEP_TYPES,
  QUEST_TYPES,
  STEP_CONDITION_TYPES,
  STEP_REWARD_TYPES,
  type QuestCreateInput,
  type QuestEdgeCreateInput,
  type QuestEdgeRevisionInput,
  type QuestListQuery,
  type QuestRevisionInput,
  type QuestStepCreateInput,
  type QuestStepRevisionInput,
  type QuestValidationIssue,
  type QuestValidationResult,
  type StepConditionCreateInput,
  type StepConditionRevisionInput,
  type StepRewardCreateInput,
  type StepRewardRevisionInput,
} from "./types.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,79}$/;
const KEY_PATTERN = /^[a-z][a-z0-9_.-]{1,79}$/;
const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,3})?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isBoundedJsonObject(value: unknown, maxBytes: number): value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    return false;
  }
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === "string" && Buffer.byteLength(encoded, "utf8") <= maxBytes;
  } catch {
    return false;
  }
}

function toResult<T>(parsed: z.ZodSafeParseResult<T>): QuestValidationResult<T> {
  if (parsed.success) {
    return { success: true, data: parsed.data };
  }
  return {
    success: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      code: issue.code,
      message: issue.message,
    })),
  };
}

const uuidSchema = z.string().regex(UUID_PATTERN, "Expected a UUID.");
const slugSchema = z.string().trim().regex(SLUG_PATTERN).max(80);
const keySchema = z.string().trim().regex(KEY_PATTERN).max(80);
const nullableText = (max: number) => z.string().trim().max(max).nullable();
const sourceFields = {
  sourceId: uuidSchema,
  changeSummary: nullableText(2_000).optional().default(null),
};

const jsonObjectSchema = (maxBytes: number) =>
  z.custom<Record<string, unknown> | null>(
    (value) => value === null || isBoundedJsonObject(value, maxBytes),
    "Expected a bounded JSON object or null.",
  );

const questRevisionSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    summary: nullableText(4_000).optional().default(null),
    levelHint: nullableText(120).optional().default(null),
    ...sourceFields,
  })
  .strict();

const questCreateSchema = z
  .object({
    slug: slugSchema,
    questType: z.enum(QUEST_TYPES),
    sideScope: z.enum(QUEST_SIDE_SCOPES).optional().default("any"),
    factionId: uuidSchema.nullable().optional().default(null),
    ...questRevisionSchema.shape,
  })
  .strict();

const questStepRevisionSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(8_000),
    stepType: z.enum(QUEST_STEP_TYPES),
    ...sourceFields,
  })
  .strict();

const questStepCreateSchema = z
  .object({
    stepKey: keySchema,
    ...questStepRevisionSchema.shape,
  })
  .strict();

const questEdgeRevisionSchema = z
  .object({
    condition: jsonObjectSchema(8_192).optional().default(null),
    ...sourceFields,
  })
  .strict();

const questEdgeCreateSchema = z
  .object({
    toQuestId: uuidSchema,
    relation: z.enum(QUEST_EDGE_RELATIONS),
    ...questEdgeRevisionSchema.shape,
  })
  .strict();

const stepConditionRevisionSchema = z
  .object({
    conditionType: z.enum(STEP_CONDITION_TYPES),
    params: jsonObjectSchema(8_192).optional().default({}),
    description: nullableText(2_000).optional().default(null),
    ...sourceFields,
  })
  .strict();

const stepConditionCreateSchema = z
  .object({
    conditionKey: keySchema,
    ...stepConditionRevisionSchema.shape,
  })
  .strict();

const stepRewardRevisionSchema = z
  .object({
    rewardType: z.enum(STEP_REWARD_TYPES),
    itemRevisionId: uuidSchema.nullable().optional().default(null),
    amount: z
      .string()
      .regex(AMOUNT_PATTERN, "Amount must be a positive decimal with up to 3 fractional digits.")
      .nullable()
      .optional()
      .default(null),
    note: nullableText(2_000).optional().default(null),
    isOptimal: z.boolean().optional().default(false),
    ...sourceFields,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.rewardType === "item" && value.itemRevisionId === null) {
      context.addIssue({
        code: "custom",
        path: ["itemRevisionId"],
        message: "An item reward must reference an exact item revision.",
      });
    }
    if (value.rewardType !== "item" && value.itemRevisionId !== null) {
      context.addIssue({
        code: "custom",
        path: ["itemRevisionId"],
        message: "Only an item reward may reference an item revision.",
      });
    }
    if (value.amount !== null && Number(value.amount) <= 0) {
      context.addIssue({
        code: "custom",
        path: ["amount"],
        message: "Amount must be greater than zero.",
      });
    }
  });

const stepRewardCreateSchema = z
  .object({
    rewardKey: keySchema,
    ...stepRewardRevisionSchema.shape,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.rewardType === "item" && value.itemRevisionId === null) {
      context.addIssue({
        code: "custom",
        path: ["itemRevisionId"],
        message: "An item reward must reference an exact item revision.",
      });
    }
    if (value.rewardType !== "item" && value.itemRevisionId !== null) {
      context.addIssue({
        code: "custom",
        path: ["itemRevisionId"],
        message: "Only an item reward may reference an item revision.",
      });
    }
    if (value.amount !== null && Number(value.amount) <= 0) {
      context.addIssue({
        code: "custom",
        path: ["amount"],
        message: "Amount must be greater than zero.",
      });
    }
  });

function parse<T>(schema: z.ZodType<T>, value: unknown): QuestValidationResult<T> {
  return toResult(schema.safeParse(value));
}

export function parseCreateQuestInput(value: unknown): QuestValidationResult<QuestCreateInput> {
  return parse(questCreateSchema, value);
}

export function parseQuestRevisionInput(value: unknown): QuestValidationResult<QuestRevisionInput> {
  return parse(questRevisionSchema, value);
}

export function parseCreateQuestStepInput(
  value: unknown,
): QuestValidationResult<QuestStepCreateInput> {
  return parse(questStepCreateSchema, value);
}

export function parseQuestStepRevisionInput(
  value: unknown,
): QuestValidationResult<QuestStepRevisionInput> {
  return parse(questStepRevisionSchema, value);
}

export function parseCreateQuestEdgeInput(
  value: unknown,
): QuestValidationResult<QuestEdgeCreateInput> {
  return parse(questEdgeCreateSchema, value);
}

export function parseQuestEdgeRevisionInput(
  value: unknown,
): QuestValidationResult<QuestEdgeRevisionInput> {
  return parse(questEdgeRevisionSchema, value);
}

export function parseCreateStepConditionInput(
  value: unknown,
): QuestValidationResult<StepConditionCreateInput> {
  return parse(stepConditionCreateSchema, value);
}

export function parseStepConditionRevisionInput(
  value: unknown,
): QuestValidationResult<StepConditionRevisionInput> {
  return parse(stepConditionRevisionSchema, value);
}

export function parseCreateStepRewardInput(
  value: unknown,
): QuestValidationResult<StepRewardCreateInput> {
  return parse(stepRewardCreateSchema, value);
}

export function parseStepRewardRevisionInput(
  value: unknown,
): QuestValidationResult<StepRewardRevisionInput> {
  return parse(stepRewardRevisionSchema, value);
}

export function defaultQuestListQuery(): QuestListQuery {
  return { search: "", page: 1, pageSize: QUEST_LIST_DEFAULT_PAGE_SIZE };
}

export function parseQuestListQuery(
  params: URLSearchParams | Record<string, string | string[] | undefined>,
): QuestValidationResult<QuestListQuery> {
  const values = params instanceof URLSearchParams
    ? {
        search: params.get("search") ?? "",
        page: params.get("page") ?? "1",
        pageSize: params.get("pageSize") ?? String(QUEST_LIST_DEFAULT_PAGE_SIZE),
      }
    : {
        search: Array.isArray(params.search) ? params.search[0] ?? "" : params.search ?? "",
        page: Array.isArray(params.page) ? params.page[0] ?? "" : params.page ?? "1",
        pageSize: Array.isArray(params.pageSize)
          ? params.pageSize[0] ?? ""
          : params.pageSize ?? String(QUEST_LIST_DEFAULT_PAGE_SIZE),
      };
  const page = /^\d{1,5}$/.test(values.page) ? Number(values.page) : Number.NaN;
  const pageSize = /^\d{1,3}$/.test(values.pageSize) ? Number(values.pageSize) : Number.NaN;
  const issues: QuestValidationIssue[] = [];
  if (values.search.length > 100 || values.search !== values.search.trim()) {
    issues.push({ path: "search", code: "invalid_search", message: "Search must be <= 100 trimmed characters." });
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > QUEST_LIST_MAX_PAGE) {
    issues.push({ path: "page", code: "invalid_page", message: "Page is out of range." });
  }
  if (!(QUEST_LIST_PAGE_SIZES as readonly number[]).includes(pageSize) || pageSize > QUEST_LIST_MAX_PAGE_SIZE) {
    issues.push({ path: "pageSize", code: "invalid_page_size", message: "Page size is not allowed." });
  }
  if (issues.length > 0) {
    return { success: false, issues };
  }
  return { success: true, data: { search: values.search, page, pageSize } };
}
