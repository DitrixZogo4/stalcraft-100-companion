import type {
  ClaimConfidence,
  ClaimHistoryQuery,
  ClaimReviewDecision,
  ClaimSubjectType,
  ClaimsListQuery,
} from "@stalcraft/core";

/**
 * Runtime label/option maps for the owner review UI. Kept local (type-only
 * core imports) so client components never pull server-side core modules.
 */

export const CLAIM_CONFIDENCE_OPTIONS: readonly ClaimConfidence[] = [
  "verified_official",
  "verified_multi",
  "community",
  "unconfirmed",
  "disputed",
  "outdated",
];

export const CLAIM_SUBJECT_TYPE_OPTIONS: readonly ClaimSubjectType[] = [
  "quest_revision_id",
  "quest_step_revision_id",
  "dialogue_option_revision_id",
  "choice_consequence_revision_id",
  "step_reward_revision_id",
  "quest_edge_revision_id",
  "step_condition_revision_id",
  "map_marker_revision_id",
  "collectible_revision_id",
  "item_revision_id",
  "faction_revision_id",
  "reward_campaign_revision_id",
];

export const CLAIM_CONFIDENCE_LABELS: Record<ClaimConfidence, string> = {
  verified_official: "Подтверждено официально",
  verified_multi: "Подтверждено несколькими источниками",
  community: "Подтверждено сообществом",
  unconfirmed: "Не подтверждено",
  disputed: "Оспаривается",
  outdated: "Устарело",
};

export const CLAIM_CONFIDENCE_TONES: Record<ClaimConfidence, string> = {
  verified_official: "badge-ok",
  verified_multi: "badge-ok",
  community: "badge-info",
  unconfirmed: "badge-muted",
  disputed: "badge-error",
  outdated: "badge-manual",
};

export const CLAIM_CONFIDENCE_CRITERIA: Record<ClaimConfidence, string> = {
  verified_official:
    "Нужен просмотренный источник tier S0 (не manual_owner_observation) и явное подтверждение владельца, что доказательство проверено.",
  verified_multi:
    "Нужны минимум два независимых источника tier S1–S2 с разными source_id, подтверждение независимости и отсутствия противоречий.",
  community:
    "Нужен источник tier S2–S3 (ручное наблюдение допустимо только для этого статуса) и подтверждение отсутствия противоречий с S0–S1.",
  unconfirmed: "Данных недостаточно; доказательства не требуются.",
  disputed:
    "Нужны минимум два доказательства из разных источников с зафиксированным противоречием и обязательная причина.",
  outdated:
    "Нужна обязательная причина устаревания и подтверждение, что она связана с изменением игры или версии.",
};

export const CLAIM_SUBJECT_TYPE_LABELS: Record<ClaimSubjectType, string> = {
  quest_revision_id: "Задание",
  quest_step_revision_id: "Шаг задания",
  dialogue_option_revision_id: "Вариант диалога",
  choice_consequence_revision_id: "Последствие выбора",
  step_reward_revision_id: "Награда шага",
  quest_edge_revision_id: "Связь заданий",
  step_condition_revision_id: "Условие шага",
  map_marker_revision_id: "Маркер карты",
  collectible_revision_id: "Коллекция",
  item_revision_id: "Предмет",
  faction_revision_id: "Фракция",
  reward_campaign_revision_id: "Кампания наград",
};

export const CLAIM_CONFIDENCE_FILTER_OPTIONS: readonly (ClaimConfidence | "all")[] = [
  "all",
  ...CLAIM_CONFIDENCE_OPTIONS,
];

export const CLAIM_SUBJECT_TYPE_FILTER_OPTIONS: readonly (ClaimSubjectType | "all")[] = [
  "all",
  ...CLAIM_SUBJECT_TYPE_OPTIONS,
];

export function formatClaimConfidenceFilter(filter: ClaimConfidence | "all"): string {
  return filter === "all" ? "Все статусы" : CLAIM_CONFIDENCE_LABELS[filter];
}

export function formatClaimSubjectTypeFilter(filter: ClaimSubjectType | "all"): string {
  return filter === "all" ? "Все типы субъектов" : CLAIM_SUBJECT_TYPE_LABELS[filter];
}

export const CLAIM_REVIEW_DECISION_OPTIONS: readonly {
  readonly value: ClaimReviewDecision;
  readonly label: string;
}[] = [
  { value: "confirm", label: "Подтвердить утверждение" },
  { value: "reject", label: "Отклонить (вернуть unconfirmed)" },
  { value: "dispute", label: "Оспорить (disputed)" },
  { value: "mark_outdated", label: "Пометить устаревшим (outdated)" },
];

export const CLAIM_REVIEW_DECISION_LABELS: Record<ClaimReviewDecision, string> = {
  confirm: "Подтвердить",
  reject: "Отклонить",
  dispute: "Оспорить",
  mark_outdated: "Пометить устаревшим",
};

export const CLAIM_REVIEW_DECISION_CONFIDENCES: Record<
  ClaimReviewDecision,
  readonly ClaimConfidence[]
> = {
  confirm: ["verified_official", "verified_multi", "community"],
  reject: ["unconfirmed"],
  dispute: ["disputed"],
  mark_outdated: ["outdated"],
};

export const CLAIM_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

/** Builds a `/claims` URL preserving filters and resetting/setting pagination. */
export function buildClaimsHref(
  query: ClaimsListQuery,
  overrides: Partial<Pick<ClaimsListQuery, "page">> = {},
): string {
  const params = new URLSearchParams();
  if (query.confidence !== "all") {
    params.set("confidence", query.confidence);
  }
  if (query.subjectType !== "all") {
    params.set("subjectType", query.subjectType);
  }
  const page = overrides.page ?? query.page;
  if (page > 1) {
    params.set("page", String(page));
  }
  if (query.pageSize !== 20) {
    params.set("pageSize", String(query.pageSize));
  }
  const serialized = params.toString();
  return serialized.length > 0 ? `/claims?${serialized}` : "/claims";
}

/** Builds a claim detail URL with history pagination and the `#history` anchor. */
export function buildClaimHistoryHref(
  claimId: string,
  query: ClaimHistoryQuery,
  overrides: Partial<Pick<ClaimHistoryQuery, "page">> = {},
): string {
  const params = new URLSearchParams();
  const page = overrides.page ?? query.page;
  if (page > 1) {
    params.set("page", String(page));
  }
  if (query.pageSize !== 20) {
    params.set("pageSize", String(query.pageSize));
  }
  const base = `/claims/${encodeURIComponent(claimId)}`;
  const serialized = params.toString();
  return serialized.length > 0 ? `${base}?${serialized}#history` : `${base}#history`;
}

const CLAIM_ISSUE_MESSAGES: Record<string, string> = {
  invalid_body: "Тело запроса должно быть корректным JSON-объектом.",
  invalid_id: "Некорректный идентификатор утверждения.",
  invalid_query: "Некорректные параметры запроса.",
  invalid_page: "Некорректный номер страницы.",
  invalid_page_size: "Некорректный размер страницы.",
  invalid_decision: "Недопустимое решение ревью.",
  invalid_confidence: "Недопустимый статус достоверности.",
  decision_confidence_mismatch: "Выбранное решение не соответствует целевому статусу.",
  review_reason_required: "Укажите причину решения (не короче 10 символов).",
  review_reason_too_long: "Причина решения слишком длинная.",
  review_evidence_required:
    "Выберите доказательства, которые вы проверили (для подтверждения нужно минимум одно, для оспаривания — минимум два из разных источников).",
  review_confirmation_required:
    "Подтвердите, что выбранные доказательства проверены и соответствуют критериям статуса.",
  independence_confirmation_required:
    "Для verified_multi подтвердите независимость выбранных источников.",
  no_contradiction_confirmation_required: "Подтвердите отсутствие противоречий между источниками.",
  game_change_confirmation_required:
    "Для outdated подтвердите, что причина связана с изменением игры или версии.",
  invalid_evidence_id: "Некорректный идентификатор доказательства.",
  duplicate_evidence_id: "Идентификатор доказательства указан дважды.",
  invalid_value: "Значение value должно быть корректным JSON и не может быть null.",
  value_too_large: "Значение value слишком большое.",
  immutable_field: "Это системное поле управляется сервером и не может быть изменено.",
  unknown_field: "Неизвестное поле запроса.",
};

const CLAIM_REVIEW_ERROR_MESSAGES: Record<string, string> = {
  confidence_requires_evidence:
    "Для статуса выше unconfirmed нужно хотя бы одно доказательство в claim_sources.",
  manual_only_confidence:
    "Только manual_owner_observation не позволяет выставить verified_official или verified_multi (максимум community).",
  confidence_policy_failed:
    "Выбранные доказательства не соответствуют критериям статуса по SOURCES.md (tier источников, независимость или противоречия).",
  evidence_not_found:
    "Одно из выбранных доказательств не принадлежит этому утверждению. Обновите страницу.",
  reviewer_not_found: "Учётная запись владельца не найдена. Войдите заново.",
  not_found: "Утверждение не найдено. Возможно, ссылка устарела.",
  csrf: "Защита CSRF отклонила запрос. Обновите страницу и повторите действие.",
  unauthorized: "Сессия владельца истекла. Войдите заново.",
  invalid_id: "Некорректный идентификатор утверждения.",
  internal: "Внутренняя ошибка сервера. Попробуйте позже.",
};

export function describeClaimIssue(issue: {
  readonly code: string;
  readonly message: string;
}): string {
  return CLAIM_ISSUE_MESSAGES[issue.code] ?? issue.message;
}

export function formatClaimIssueLine(issue: {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}): string {
  const text = describeClaimIssue(issue);
  return issue.path.length > 0 ? `${issue.path}: ${text}` : text;
}

export function describeClaimReviewError(code: string | null | undefined): string {
  if (!code) {
    return "Не удалось сохранить решение ревью. Попробуйте ещё раз.";
  }
  return (
    CLAIM_REVIEW_ERROR_MESSAGES[code] ?? "Не удалось сохранить решение ревью. Попробуйте ещё раз."
  );
}

/** Compact JSON preview for claim values (never throws). */
export function formatClaimValue(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
}
