import { z } from "zod";
import {
  CHOICE_CONSEQUENCE_TYPES,
  isChoiceConsequenceTargetValid,
  DIALOGUE_LIST_DEFAULT_PAGE_SIZE,
  DIALOGUE_LIST_MAX_PAGE,
  DIALOGUE_LIST_MAX_PAGE_SIZE,
  DIALOGUE_LIST_PAGE_SIZES,
  DIALOGUE_NODE_SPEAKERS,
  type ChoiceConsequenceCreateInput,
  type ChoiceConsequenceRevisionInput,
  type DialogueCreateInput,
  type DialogueListQuery,
  type DialogueNodeCreateInput,
  type DialogueNodeRevisionInput,
  type DialogueOptionCreateInput,
  type DialogueOptionRevisionInput,
  type DialogueValidationIssue,
  type DialogueValidationResult,
} from "./types.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[a-z][a-z0-9_.-]{1,79}$/;

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function boundedObject(value: unknown, maxBytes: number): value is Record<string, unknown> | null {
  if (value === null) return true;
  if (!plainObject(value)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8") <= maxBytes;
  } catch {
    return false;
  }
}

function toResult<T>(parsed: z.ZodSafeParseResult<T>): DialogueValidationResult<T> {
  if (parsed.success) return { success: true, data: parsed.data };
  return {
    success: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      code: issue.code,
      message: issue.message,
    })),
  };
}

const uuid = z.string().regex(UUID, "Expected a UUID.");
const nullableText = (max: number) =>
  z.string().trim().max(max).nullable().optional().default(null);
const key = z.string().trim().regex(KEY).max(80);
const source = {
  sourceId: uuid,
  changeSummary: nullableText(2_000),
};

const nodeRevisionShape = {
  speaker: z.enum(DIALOGUE_NODE_SPEAKERS),
  npcName: nullableText(120),
  text: z.string().trim().min(1).max(8_000),
  position: z.number().int().min(0).max(10_000),
  ...source,
};
const nodeRevisionSchema = z.object(nodeRevisionShape).strict();
const dialogueCreateSchema = z
  .object({
    questId: uuid.nullable().optional().default(null),
    stepId: uuid.nullable().optional().default(null),
    nodeKey: key,
    ...nodeRevisionShape,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.stepId !== null && value.questId === null) {
      ctx.addIssue({
        code: "custom",
        path: ["questId"],
        message: "A step-linked dialogue must also include its quest.",
      });
    }
  });
const nodeCreateSchema = z
  .object({
    nodeKey: key,
    stepId: uuid.nullable().optional().default(null),
    ...nodeRevisionShape,
  })
  .strict();

const requirementSchema = z.custom<Record<string, unknown> | null>(
  (value) => boundedObject(value, 8_192),
  "Expected a bounded JSON object or null.",
);
const optionRevisionShape = {
  text: z.string().trim().min(1).max(2_000),
  position: z.number().int().min(0).max(10_000),
  nextNodeId: uuid.nullable().optional().default(null),
  requirement: requirementSchema.optional().default(null),
  isRecommended: z.boolean().optional().default(false),
  recommendationReason: nullableText(2_000),
  ...source,
};
const optionRevisionSchema = z
  .object(optionRevisionShape)
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.isRecommended &&
      (!value.recommendationReason || value.recommendationReason.length < 10)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["recommendationReason"],
        message: "A recommendation requires a reason of at least 10 characters.",
      });
    }
  });
const optionCreateSchema = z
  .object({
    optionKey: key,
    ...optionRevisionShape,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.isRecommended) {
      ctx.addIssue({
        code: "custom",
        path: ["isRecommended"],
        message:
          "A new option starts unrecommended; create and review an evidence claim before recommending it in a later revision.",
      });
    }
  });

const paramsSchema = z.custom<Record<string, unknown>>(
  (value) => plainObject(value) && boundedObject(value, 8_192),
  "Expected a bounded JSON object.",
);
const consequenceRevisionShape = {
  consequenceType: z.enum(CHOICE_CONSEQUENCE_TYPES),
  targetQuestRevisionId: uuid.nullable().optional().default(null),
  targetStepRevisionId: uuid.nullable().optional().default(null),
  targetItemRevisionId: uuid.nullable().optional().default(null),
  params: paramsSchema.optional().default({}),
  description: z.string().trim().min(1).max(4_000),
  isPositive: z.boolean().nullable().optional().default(null),
  ...source,
};
function validateConsequenceTargetMatrix(
  value: z.infer<z.ZodObject<typeof consequenceRevisionShape>>,
  ctx: z.RefinementCtx,
): void {
  if (isChoiceConsequenceTargetValid(value)) return;
  ctx.addIssue({
    code: "custom",
    path: ["targetQuestRevisionId"],
    message:
      value.consequenceType === "quest_unlock" || value.consequenceType === "quest_block"
        ? "This consequence requires exactly one quest revision target and no step/item target."
        : value.consequenceType === "item"
          ? "An item consequence requires exactly one item revision target and no quest/step target."
          : "This consequence type does not accept a target revision; describe its effect in params and description.",
  });
}

const consequenceRevisionSchema = z
  .object(consequenceRevisionShape)
  .strict()
  .superRefine(validateConsequenceTargetMatrix);

const consequenceCreateSchema = z
  .object({
    consequenceKey: key,
    ...consequenceRevisionShape,
  })
  .strict()
  .superRefine(validateConsequenceTargetMatrix);

function parse<T>(schema: z.ZodType<T>, raw: unknown): DialogueValidationResult<T> {
  return toResult(schema.safeParse(raw));
}

export function parseDialogueCreateInput(
  raw: unknown,
): DialogueValidationResult<DialogueCreateInput> {
  return parse(dialogueCreateSchema, raw);
}
export function parseDialogueNodeCreateInput(
  raw: unknown,
): DialogueValidationResult<DialogueNodeCreateInput> {
  return parse(nodeCreateSchema, raw);
}
export function parseDialogueNodeRevisionInput(
  raw: unknown,
): DialogueValidationResult<DialogueNodeRevisionInput> {
  return parse(nodeRevisionSchema, raw);
}
export function parseDialogueOptionCreateInput(
  raw: unknown,
): DialogueValidationResult<DialogueOptionCreateInput> {
  return parse(optionCreateSchema, raw);
}
export function parseDialogueOptionRevisionInput(
  raw: unknown,
): DialogueValidationResult<DialogueOptionRevisionInput> {
  return parse(optionRevisionSchema, raw);
}
export function parseChoiceConsequenceCreateInput(
  raw: unknown,
): DialogueValidationResult<ChoiceConsequenceCreateInput> {
  return parse(consequenceCreateSchema, raw);
}
export function parseChoiceConsequenceRevisionInput(
  raw: unknown,
): DialogueValidationResult<ChoiceConsequenceRevisionInput> {
  return parse(consequenceRevisionSchema, raw);
}

export function parseDialogueListQuery(
  params: URLSearchParams | Record<string, string | string[] | undefined>,
): DialogueValidationResult<DialogueListQuery> {
  const values =
    params instanceof URLSearchParams
      ? {
          search: params.get("search") ?? "",
          page: params.get("page") ?? "1",
          pageSize: params.get("pageSize") ?? String(DIALOGUE_LIST_DEFAULT_PAGE_SIZE),
        }
      : {
          search: Array.isArray(params.search) ? (params.search[0] ?? "") : (params.search ?? ""),
          page: Array.isArray(params.page) ? (params.page[0] ?? "") : (params.page ?? "1"),
          pageSize: Array.isArray(params.pageSize)
            ? (params.pageSize[0] ?? "")
            : (params.pageSize ?? String(DIALOGUE_LIST_DEFAULT_PAGE_SIZE)),
        };
  const page = /^\d{1,5}$/.test(values.page) ? Number(values.page) : Number.NaN;
  const pageSize = /^\d{1,3}$/.test(values.pageSize) ? Number(values.pageSize) : Number.NaN;
  const issues: DialogueValidationIssue[] = [];
  if (values.search.length > 100 || values.search !== values.search.trim()) {
    issues.push({
      path: "search",
      code: "invalid_search",
      message: "Search must be <= 100 trimmed characters.",
    });
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > DIALOGUE_LIST_MAX_PAGE) {
    issues.push({ path: "page", code: "invalid_page", message: "Page is out of range." });
  }
  if (
    !(DIALOGUE_LIST_PAGE_SIZES as readonly number[]).includes(pageSize) ||
    pageSize > DIALOGUE_LIST_MAX_PAGE_SIZE
  ) {
    issues.push({
      path: "pageSize",
      code: "invalid_page_size",
      message: "Page size is not allowed.",
    });
  }
  if (issues.length > 0) return { success: false, issues };
  return { success: true, data: { search: values.search, page, pageSize } };
}
